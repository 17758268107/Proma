/**
 * Agent 文件写入快照（回退时反向还原）
 *
 * 记录 Pi Write / Edit 每次落盘前的原内容（前镜像）与写成功后的内容（后镜像），
 * 用内容寻址 blob 去重存放。回退时按 seq 倒序，把边界之后的已提交写入还原到写入前的状态。
 * manifest 完全没有条目的文件（快照被跳过，或快照上线前的历史轮次），改走被丢弃消息里的
 * Edit 参数逆向重放（newText → oldText）；历史 Write 一律不猜，只记 skipped 原因。
 * Bash / PowerShell 造成的文件改动由 agent-shell-snapshot.ts 的只读 git 快照兜底，还原排在上述两套机制之后。
 * 每次恢复同时写 restore-journal.jsonl（每个被改文件的「恢复前内容」），供撤销回退正向重放。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { SDKMessage } from '@proma/shared'
import { normalizePathForCompare } from '@proma/shared'
import { getAgentFileSnapshotsDir, getAgentSessionMessagesPath, getAgentSessionsIndexPath } from './config-paths'
import { rmSyncWithRetry } from './fs-retry'
import { readJsonFileSafe, writeTextFileAtomic } from './safe-file'
import { resolvePiSessionFile } from './pi-artifact-path'
import type { ShellPreStatusEntry, ShellRestoreCandidate, ShellSubtreeEntry, ShellTouchedFile } from './agent-shell-snapshot'
import {
  collectShellRestoreCandidates,
  isShellSnapshotRecord,
  loadPendingPreImageRefs,
  pendingPrunedSkipItem,
  readShellPreImageContent,
  restoreShellFileCandidate,
  restoreShellSnapshots,
  stashPendingPreImage,
} from './agent-shell-snapshot'

/** 超过该体积的文件不做快照，避免把大文件镜像塞进数据目录。 */
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024
/** 单会话 blobs/ 的体积上限，超过后从最旧的记录开始清理。 */
const MAX_SNAPSHOT_BLOBS_BYTES = 256 * 1024 * 1024
/** 只有这两个 Pi 内置工具会整文件落盘，可安全取到前镜像。 */
const SNAPSHOT_TOOL_NAMES = new Set(['write', 'edit'])

export interface FileSnapshotRecord {
  seq: number
  toolCallId: string
  toolName: string
  filePath: string
  assistantUuid?: string
  existed: boolean
  preBlob?: string
  postBlob?: string
  committed: boolean
  // ===== 以下字段只属于 Bash / PowerShell 的命令快照记录（toolName === 'shell'）=====
  /** 命令快照里 filePath 存快照根目录（git 仓库根或子树根）；下面几项承载快照视图。 */
  gitRoot?: string
  /** git = 仓库内 pathspec 限定快照；dir = 非 git 目录的预算内子树内容快照；mtime = git 子树超预算时的窗口降级快照。 */
  mode?: 'git' | 'dir' | 'mtime'
  /** 命令 cwd 相对 gitRoot 的前缀（正斜杠，不含结尾斜杠）；仓库根本身为空串。 */
  prefix?: string
  /** 命令实际生效目录，未快照时用它作为上报路径。 */
  cwd?: string
  /** 命令前的 HEAD（preHead）；还原一律以它为准，命令自己动了 HEAD 也不受影响。 */
  head?: string
  /** 命令后的 HEAD；与 head 不同说明命令动了 HEAD/index。 */
  postHead?: string
  headMoved?: boolean
  /** 非空说明这条命令没有可用前镜像，回退时如实上报该原因。 */
  notSnapshotReason?: string
  preStatus?: ShellPreStatusEntry[]
  /** 命令前已脏/未跟踪文件的内容 blob（git 相对路径 → blob 名）。 */
  preBlobs?: Record<string, string>
  /** 非 git 子树快照：命令前子树内每个文件的边界状态（相对命令 cwd 的正斜杠路径 → 条目）。 */
  subtreePre?: Record<string, ShellSubtreeEntry>
  blobsTruncated?: boolean
  /** mtime 模式：命令后窗口遍历的起点（命令开始时刻减去时钟误差）。 */
  windowStartMs?: number
  /** mtime 模式：窗口遍历超预算（只覆盖了预算内发现的改动）。 */
  mtimeOver?: boolean
  /** mtime 模式：超预算时实际扫过的目录条目数。 */
  mtimeScanned?: number
  /** dir 模式：子树超预算但只快照了预算内已扫到的部分（部分快照，不再整条放弃）。 */
  partial?: boolean
  /** dir 部分快照：是哪个闸先把遍历停下来的（文件数 / 累计字节 / 墙上时间）。 */
  dirScanTruncatedBy?: 'files' | 'bytes' | 'time'
  /** dir 部分快照：停下来之前实际扫到并记了前镜像的文件数。 */
  dirScanned?: number
  /** dir 部分快照：下一次续扫的起点（截断目录的绝对路径）；同 cwd 的下一次命令执行前从这里接着扫。 */
  dirScanResumedFrom?: string
  /** dir 部分快照：累计完整走过的目录数（「已覆盖 M/N 目录」的 M）。 */
  dirDirsCovered?: number
  /** dir 部分快照：已知的目录总数下限（「已覆盖 M/N 目录」的 N）。 */
  dirDirsTotal?: number
  /** headMoved 时用跟踪文件列表补查改动集，候选超出上限 = 只覆盖了一部分，如实上报。 */
  headMovedCandidatesOver?: boolean
  /**
   * 该记录落盘（命令执行完）的墙上时间（毫秒）。
   * 位置未知时用它与会话消息自带的 `_createdAt` 做区间夹逼，避免一律排到最早一侧。
   */
  committedAt?: number
  /**
   * 该记录已被某次回退消费（不再物理删除，改为打标记），值是那次回退的 rewindUndoId。
   * 打了标记的记录默认不再参与其它切点的回退；同一切点再次回退时按标记重放，结果与首次一致。
   */
  consumedByRewind?: string
  /** 消费该记录的那次回退的切点指纹（由当次保留消息 uuid 集合算出），用来判定「是不是同一个窗口」。 */
  consumedByCut?: string
  /** mtime 严格模式（settings.agentShellStrictSnapshot）：降级前那次命令前内容扫描扫完了，subtreePre 是完整前镜像。 */
  strictPre?: boolean
  /** mtime 严格模式：那次命令前内容扫描本身超预算，因此没保留任何前镜像，只能退回纯 mtime 降级。 */
  strictOver?: boolean
  /** mtime 严格模式：超预算时那次扫描实际扫过的目录条目数。 */
  strictScanned?: number
  touched?: ShellTouchedFile[]
  touchedOverflow?: boolean
  postStatusFailed?: boolean
}

export interface FileSnapshotState {
  records: FileSnapshotRecord[]
  nextSeq: number
}

/**
 * 恢复日志（撤销回退用）：每个被改文件在恢复动作之前的内容与是否存在。
 *
 * 只保留最近一次回退的恢复日志（单槽）：下次回退开始时整份重写，撤销成功后清空。
 */
interface RestoreJournalRecord {
  seq: number
  filePath: string
  /** 恢复动作之前文件是否存在；false 说明该文件是这次恢复新建的，撤销时要删掉。 */
  existed: boolean
  /** 恢复动作之前的内容，撤销时正向写回。 */
  blob?: string
  /** 恢复动作写回的内容，撤销时用来做漂移校验；恢复把文件删掉时缺省。 */
  afterBlob?: string
  /** 恢复动作之后文件是否存在；旧日志缺该字段时无法校验漂移，宁可不写回。 */
  afterExisted?: boolean
  /**
   * 窗口内每一步落盘后的内容，按 tool_call 位置升序（steps[0] = 本次回退的落点）。
   * 撤销不带 toStep 时回到 `blob`（回退前）；带 toStep 时回到对应那一步。
   * 旧日志没有该字段：只支持回到回退前，读取与撤销都不报错。
   */
  steps?: RestoreJournalStep[]
}

/** 恢复日志里窗口内的一步（一次落盘动作之后的文件状态）。 */
interface RestoreJournalStep {
  /** 步序号，按位置升序从 0 开始；`undoRewindSession(sessionId, { toStep })` 用的就是这个值。 */
  seq: number
  /** 这一步落盘之前文件是否存在（撤销回到这一步时按它决定写回还是删除）。 */
  existed: boolean
  /** 这一步落盘的内容；落盘等于删除文件时缺省。 */
  blob?: string
}

/** 按会话缓存 manifest，进程内以内存为准，每次变更整体重写文件。 */
const snapshotStates = new Map<string, FileSnapshotState>()

function manifestPath(sessionId: string): string {
  return join(getAgentFileSnapshotsDir(sessionId), 'manifest.jsonl')
}

function restoreJournalPath(sessionId: string): string {
  return join(getAgentFileSnapshotsDir(sessionId), 'restore-journal.jsonl')
}

/**
 * 某个撤销版本（rewindUndoId）自己的恢复日志。
 *
 * 撤销栈里每个版本都要能按自己的 rewindUndoId 查到当时的恢复日志，因此除了「当前待撤销」那份
 * `restore-journal.jsonl`（撤销按钮与正向重放只认这一份，保持既有口径）之外，
 * 再按版本落一份 `restore-journal-<rewindUndoId>.jsonl`；版本被挤出栈时一并删除。
 */
function versionedRestoreJournalPath(sessionId: string, rewindUndoId: string): string {
  return join(getAgentFileSnapshotsDir(sessionId), `restore-journal-${rewindUndoId}.jsonl`)
}

/** 从恢复日志文件名认出版本号（非版本日志返回 null）。 */
export function listVersionedRestoreJournals(sessionId: string): Array<{ rewindUndoId: string; filePath: string }> {
  const dir = getAgentFileSnapshotsDir(sessionId)
  if (!existsSync(dir)) return []
  const items: Array<{ rewindUndoId: string; filePath: string }> = []
  for (const name of readdirSync(dir)) {
    const matched = /^restore-journal-(.+)\.jsonl$/.exec(name)
    if (!matched?.[1]) continue
    items.push({ rewindUndoId: matched[1], filePath: join(dir, name) })
  }
  return items
}

function blobsDirPath(sessionId: string): string {
  return join(getAgentFileSnapshotsDir(sessionId), 'blobs')
}

function ensureBlobsDir(sessionId: string): string {
  const dir = blobsDirPath(sessionId)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

export function loadSnapshotState(sessionId: string): FileSnapshotState {
  const cached = snapshotStates.get(sessionId)
  if (cached) return cached

  const records: FileSnapshotRecord[] = []
  const file = manifestPath(sessionId)
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf-8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as FileSnapshotRecord
        if (typeof parsed.seq === 'number' && typeof parsed.toolCallId === 'string' && typeof parsed.filePath === 'string') {
          records.push(parsed)
        }
      } catch {
        // 损坏行直接丢弃，不影响其余记录
      }
    }
  }

  let nextSeq = records.length
  for (const record of records) nextSeq = Math.max(nextSeq, record.seq + 1)
  const state: FileSnapshotState = { records, nextSeq }
  snapshotStates.set(sessionId, state)
  return state
}

export function persistManifest(sessionId: string, state: FileSnapshotState): void {
  const lines = state.records.map((record) => JSON.stringify(record)).join('\n')
  writeTextFileAtomic(manifestPath(sessionId), lines.length > 0 ? `${lines}\n` : '')
}

/** 读恢复日志；每次现读磁盘，避免撤销与恢复跨调用踩到过期缓存。 */
function loadRestoreJournal(sessionId: string): RestoreJournalRecord[] {
  const file = restoreJournalPath(sessionId)
  if (!existsSync(file)) return []
  const entries: RestoreJournalRecord[] = []
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as RestoreJournalRecord
      if (typeof parsed.seq === 'number' && typeof parsed.filePath === 'string' && typeof parsed.existed === 'boolean') {
        entries.push(parsed)
      }
    } catch {
      // 损坏行直接丢弃，不影响其余记录
    }
  }
  return entries
}

function persistRestoreJournal(sessionId: string, entries: RestoreJournalRecord[], rewindUndoId?: string): void {
  const lines = entries.map((entry) => JSON.stringify(entry)).join('\n')
  const content = lines.length > 0 ? `${lines}\n` : ''
  writeTextFileAtomic(restoreJournalPath(sessionId), content)
  // 本轮属于某个撤销版本时，同一份日志再按版本号落一份，供数据层按 rewindUndoId 查历史版本。
  if (rewindUndoId) writeTextFileAtomic(versionedRestoreJournalPath(sessionId, rewindUndoId), content)
}

/**
 * 本轮撤销的版本 ID（由回退流程在还原之前登记，还原结束清除）。
 *
 * 恢复日志要按 rewindUndoId 分文件，但 `restoreFilesAfterMutation` 的调用点要维持既有形状
 * （契约测试锚定那句调用），所以版本 ID 走这里登记，而不是塞进那个对象字面量。
 */
const activeRewindUndoIds = new Map<string, string>()

export function setRestoreJournalVersion(sessionId: string, rewindUndoId?: string): void {
  if (rewindUndoId) activeRewindUndoIds.set(sessionId, rewindUndoId)
  else activeRewindUndoIds.delete(sessionId)
}

/** 删除某个撤销版本的恢复日志（版本被挤出栈或撤销完成后调用）。 */
export function removeVersionedRestoreJournal(sessionId: string, rewindUndoId: string): void {
  try {
    rmSyncWithRetry(versionedRestoreJournalPath(sessionId, rewindUndoId), { force: true })
  } catch (error) {
    console.warn(`[文件快照] 清理版本恢复日志失败 (${sessionId}/${rewindUndoId}):`, error)
  }
}

/** 按 rewindUndoId 读某个撤销版本的恢复日志（数据层查历史版本用；没有该版本返回空表）。 */
export function readVersionedRestoreJournal(sessionId: string, rewindUndoId: string): RestoreJournalRecord[] {
  const file = versionedRestoreJournalPath(sessionId, rewindUndoId)
  if (!existsSync(file)) return []
  try {
    return readFileSync(file, 'utf-8').split('\n').flatMap((line) => {
      const trimmed = line.trim()
      if (!trimmed) return []
      try {
        return [JSON.parse(trimmed) as RestoreJournalRecord]
      } catch {
        return []
      }
    })
  } catch (error) {
    console.warn(`[文件快照] 读取版本恢复日志失败 (${sessionId}/${rewindUndoId}):`, error)
    return []
  }
}

/**
 * 撤销版本被挤出栈时，清掉它自己的恢复日志，以及只被它引用的 blob。
 *
 * 「只被它引用」按 blob 实际被谁引用判定：manifest、当前恢复日志、还留在栈里的其它版本日志、
 * pending/ 未取回副本都算引用，因此不会误删仍被其它版本或待取回副本用到的内容。
 */
export function pruneRestoreJournalsForRemovedVersions(sessionId: string, removedIds: string[]): void {
  if (removedIds.length === 0) return
  const keptBlobs = new Set<string>()
  const addBlob = (blob: string | undefined): void => {
    if (blob) keptBlobs.add(blob)
  }
  try {
    for (const record of loadSnapshotState(sessionId).records) {
      addBlob(record.preBlob)
      addBlob(record.postBlob)
    }
  } catch { /* 清单读不到就不追加它的引用 */ }
  for (const entry of loadRestoreJournal(sessionId)) {
    addBlob(entry.blob)
    addBlob(entry.afterBlob)
  }
  for (const item of listVersionedRestoreJournals(sessionId)) {
    if (removedIds.includes(item.rewindUndoId)) continue
    for (const entry of readVersionedRestoreJournal(sessionId, item.rewindUndoId)) {
      addBlob(entry.blob)
      addBlob(entry.afterBlob)
    }
  }
  for (const ref of loadPendingPreImageRefs(sessionId)) addBlob(ref.hash)
  for (const id of removedIds) {
    for (const entry of readVersionedRestoreJournal(sessionId, id)) {
      for (const blob of [entry.blob, entry.afterBlob]) {
        if (!blob || keptBlobs.has(blob)) continue
        const target = blobPath(sessionId, blob)
        if (!target) continue
        try {
          rmSyncWithRetry(target, { force: true })
        } catch (error) {
          console.warn(`[文件快照] 清理撤销版本独占 blob 失败 (${sessionId}/${blob}):`, error)
        }
      }
    }
    removeVersionedRestoreJournal(sessionId, id)
  }
}


export function writeBlob(sessionId: string, content: Buffer): string {
  const hash = createHash('sha1').update(content).digest('hex')
  const target = join(ensureBlobsDir(sessionId), `${hash}.bin`)
  if (!existsSync(target)) writeFileSync(target, content)
  return hash
}

function blobPath(sessionId: string, hash: string | undefined): string | null {
  if (!hash) return null
  return join(blobsDirPath(sessionId), `${hash}.bin`)
}

export function readBlob(sessionId: string, hash: string | undefined): Buffer | null {
  const path = blobPath(sessionId, hash)
  if (!path || !existsSync(path)) return null
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

/** 当前磁盘内容与 blob 是否一致；大小先比对，避免为了判等整读大文件。 */
function contentMatchesBlob(absolutePath: string, path: string): boolean {
  try {
    if (statSync(absolutePath).size !== statSync(path).size) return false
    return readFileSync(absolutePath).equals(readFileSync(path))
  } catch {
    return false
  }
}

function referencedBlobs(
  records: FileSnapshotRecord[],
  journal: RestoreJournalRecord[],
  /** pending/ 里另存的脏文件前镜像引用，同样算有效引用，别被孤儿清理扫掉。 */
  pendingRefs: Array<{ hash: string }> = [],
): Set<string> {
  const used = new Set<string>()
  for (const record of records) {
    if (record.preBlob) used.add(record.preBlob)
    if (record.postBlob) used.add(record.postBlob)
    if (record.preBlobs) {
      for (const hash of Object.values(record.preBlobs)) used.add(hash)
    }
    // 非 git 子树快照与命令快照的前镜像只存在于 subtreePre / touched 里，同样是有效引用。
    if (record.subtreePre) {
      for (const entry of Object.values(record.subtreePre)) used.add(entry.hash)
    }
    if (record.touched) {
      for (const file of record.touched) {
        if (file.blob) used.add(file.blob)
      }
    }
  }
  for (const entry of journal) {
    if (entry.blob) used.add(entry.blob)
    if (entry.afterBlob) used.add(entry.afterBlob)
    // 窗口内每一步的内容都被「回到中间步」引用，回收时同样不许当成孤儿。
    for (const step of entry.steps ?? []) {
      if (step.blob) used.add(step.blob)
    }
  }
  for (const ref of pendingRefs) used.add(ref.hash)
  return used
}

/** 删除 manifest 与恢复日志都不再引用的 blob，避免 blob 目录只增不减。 */
export function removeOrphanBlobs(sessionId: string, state: FileSnapshotState): void {
  const dir = blobsDirPath(sessionId)
  if (!existsSync(dir)) return
  const used = referencedBlobs(state.records, loadRestoreJournal(sessionId), loadPendingPreImageRefs(sessionId))
  for (const name of readdirSync(dir)) {
    const hash = name.replace(/\.bin$/, '')
    if (used.has(hash) || !name.endsWith('.bin')) continue
    try {
      rmSyncWithRetry(join(dir, name), { force: true })
    } catch (error) {
      console.warn(`[文件快照] 清理孤儿 blob 失败 (${name}):`, error)
    }
  }
}

/**
 * 每个会话最多保留多少条「已被某次回退消费」的记录。L8 之后消费不再物理删除记录，
 * 否则长会话的 manifest 与 blobs/ 会只增不减；超出上限时从最旧的已消费记录开始回收。
 * 未消费的记录（还能被回退到的）一律不删。
 */
export const MAX_CONSUMED_SNAPSHOT_RECORDS = 500
let consumedRetentionLimit = MAX_CONSUMED_SNAPSHOT_RECORDS
export const setConsumedRetentionLimitForTest = (limit: number): void => {
  consumedRetentionLimit = Math.max(0, limit)
}

/** 当前生效的已消费记录保留上限（回收测试与排障用）。 */
export const getConsumedRetentionLimit = (): number => consumedRetentionLimit

/**
 * 回收已被回退消费的记录，以及只被这些记录引用的 blob。三个安全时机：
 * 1. 新的回退消费了**不同**切点（传 keepCut）：旧切点那批再也用不上；
 * 2. 撤销回退完成后顺带跑一遍，兜住异常中断留下的残留；
 * 3. 已消费记录数超出上限：从最旧的开始清。
 * 删除后统一交给 removeOrphanBlobs —— 它按 manifest + 恢复日志 + pending 索引判断引用，
 * 所以仍被别处（含 pending 前镜像、窗口内中间步）引用的 blob 不会被误删；
 * 未消费的记录一律不删。
 */
export function pruneConsumedSnapshotRecords(
  sessionId: string,
  options?: { keepCut?: string },
): { removedRecords: number } {
  const state = loadSnapshotState(sessionId)
  const consumed = state.records
    .filter((record) => Boolean(record.consumedByRewind))
    .sort((a, b) => a.seq - b.seq)
  const doomed: FileSnapshotRecord[] = []
  if (options?.keepCut !== undefined) {
    doomed.push(...consumed.filter((record) => record.consumedByCut !== options.keepCut))
  }
  const doomedSeqs = new Set(doomed.map((record) => record.seq))
  const remaining = consumed.length - doomed.length
  if (remaining > consumedRetentionLimit) {
    doomed.push(
      ...consumed.filter((record) => !doomedSeqs.has(record.seq)).slice(0, remaining - consumedRetentionLimit),
    )
  }
  if (doomed.length === 0) return { removedRecords: 0 }
  const remove = new Set(doomed.map((record) => record.seq))
  state.records = state.records.filter((record) => !remove.has(record.seq))
  persistManifest(sessionId, state)
  removeOrphanBlobs(sessionId, state)
  return { removedRecords: doomed.length }
}

function blobsTotalBytes(dir: string): number {
  let total = 0
  for (const name of readdirSync(dir).filter((item) => item.endsWith('.bin'))) {
    try {
      total += statSync(join(dir, name)).size
    } catch {
      // 计不到体积就跳过该项
    }
  }
  return total
}

/** blobs 目录超过上限时，从最旧的记录开始整条丢弃。 */
function pruneSnapshotBlobs(sessionId: string, state: FileSnapshotState): void {
  const dir = blobsDirPath(sessionId)
  if (!existsSync(dir)) return
  if (blobsTotalBytes(dir) <= MAX_SNAPSHOT_BLOBS_BYTES) return

  let changed = false
  for (const record of [...state.records].sort((a, b) => a.seq - b.seq)) {
    if (blobsTotalBytes(dir) <= MAX_SNAPSHOT_BLOBS_BYTES) break
    state.records = state.records.filter((item) => item.seq !== record.seq)
    removeOrphanBlobs(sessionId, state)
    changed = true
  }
  if (changed) persistManifest(sessionId, state)
}

export function compareKey(path: string): string {
  const normalized = normalizePathForCompare(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isInsideDirectory(childPath: string, parentPath: string): boolean {
  const rel = relative(compareKey(parentPath), compareKey(childPath))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function hasSkippedPathSegment(path: string): boolean {
  return compareKey(path).split('/').some((segment) => segment === 'node_modules' || segment === '.git')
}

export function displayPath(absolutePath: string, cwd: string | undefined): string {
  if (cwd) {
    const rel = relative(cwd, absolutePath)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return normalizePathForCompare(rel)
  }
  return absolutePath
}

/** 取该 toolCallId 最近一条尚未提交的记录；同一 toolCallId 重试时以最后一条为准。 */
function findPendingRecord(records: FileSnapshotRecord[], toolCallId: string): FileSnapshotRecord | undefined {
  for (const record of [...records].reverse()) {
    if (record.toolCallId === toolCallId && !record.committed) return record
  }
  return undefined
}

export interface RecordFileMutationPreImageInput {
  sessionId: string
  toolCallId: string
  toolName: string
  filePath: string
  cwd: string
}

/** 写文件前记录前镜像；任何异常都不得让工具失败。 */
export async function recordFileMutationPreImage(input: RecordFileMutationPreImageInput): Promise<void> {
  if (!SNAPSHOT_TOOL_NAMES.has(input.toolName)) return
  try {
    const absolute = resolve(input.cwd, input.filePath)
    // 工具参数里明确给出的绝对路径，即便落在 cwd 外也照样快照；相对路径仍不得越过 cwd。
    if (!isAbsolute(input.filePath) && !isInsideDirectory(absolute, input.cwd)) return
    if (hasSkippedPathSegment(absolute)) return

    let existed = false
    let content: Buffer | null = null
    try {
      const stat = statSync(absolute)
      if (!stat.isFile()) return
      if (stat.size > MAX_SNAPSHOT_BYTES) return
      existed = true
      content = readFileSync(absolute)
    } catch (error) {
      // 只有「文件本来就不存在」才按新文件记录，其它读取失败一律放弃快照。
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn(`[文件快照] 读取前镜像失败，跳过快照: ${absolute}`)
        return
      }
    }

    const state = loadSnapshotState(input.sessionId)
    state.records.push({
      seq: state.nextSeq,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      filePath: normalizePathForCompare(absolute),
      existed,
      ...(content ? { preBlob: writeBlob(input.sessionId, content) } : {}),
      committed: false,
    })
    state.nextSeq += 1
    persistManifest(input.sessionId, state)
    pruneSnapshotBlobs(input.sessionId, state)
  } catch (error) {
    console.warn(`[文件快照] 记录前镜像失败 (${input.toolName}):`, error)
  }
}

export interface CommitFileMutationInput {
  sessionId: string
  toolCallId: string
  isError: boolean
}

/** 工具返回后补后镜像并标记已提交；失败的那次直接从 manifest 抹掉。 */
export async function commitFileMutation(input: CommitFileMutationInput): Promise<void> {
  try {
    const state = loadSnapshotState(input.sessionId)
    const record = findPendingRecord(state.records, input.toolCallId)
    if (!record) return

    if (input.isError) {
      state.records = state.records.filter((item) => item !== record)
      persistManifest(input.sessionId, state)
      removeOrphanBlobs(input.sessionId, state)
      return
    }

    let postBlob: string | undefined
    try {
      postBlob = writeBlob(input.sessionId, readFileSync(record.filePath))
    } catch {
      // 写成功后文件却读不到：留空 postBlob，回退时按「无法确认」处理，绝不擅自覆盖。
      postBlob = undefined
    }
    state.records = state.records.map((item) => (
      item === record ? { ...item, committed: true as const, committedAt: Date.now(), ...(postBlob ? { postBlob } : {}) } : item
    ))
    persistManifest(input.sessionId, state)
  } catch (error) {
    console.warn(`[文件快照] 提交后镜像失败 (${input.toolCallId}):`, error)
  }
}

export interface StampFileSnapshotUuidsInput {
  sessionId: string
  uuidByToolCallId: Map<string, string>
}

/** 轮次 uuid 落定后回填 manifest；已 stamp 过的不覆盖。 */
export function stampFileSnapshotUuids(input: StampFileSnapshotUuidsInput): void {
  try {
    if (input.uuidByToolCallId.size === 0) return
    const state = loadSnapshotState(input.sessionId)
    let changed = false
    state.records = state.records.map((record) => {
      if (record.assistantUuid) return record
      const uuid = input.uuidByToolCallId.get(record.toolCallId)
      if (!uuid) return record
      changed = true
      return { ...record, assistantUuid: uuid }
    })
    if (changed) persistManifest(input.sessionId, state)
  } catch (error) {
    console.warn(`[文件快照] 回填轮次 uuid 失败 (${input.sessionId}):`, error)
  }
}

export interface RestoreFilesAfterMutationInput {
  sessionId: string
  retainedAssistantUuids: Set<string>
  /** 相对显示路径的基准目录；省略时返回绝对路径。 */
  cwd?: string
  /** 回退丢弃的那段消息；用于对 manifest 完全没覆盖的文件逆向重放历史 Edit。 */
  droppedMessages?: SDKMessage[]
  /** 本轮撤销版本 ID：恢复日志除「当前待撤销」那份外，再按它落一份该版本自己的文件。 */
  rewindUndoId?: string
}

export interface RestoreFilesAfterMutationResult {
  filesChanged: string[]
  skipped: Array<{ filePath: string; reason: string }>
}

/** 历史写入里可能出现的工具名；MultiEdit 只是 Proma 显示别名，同样按 edit 处理。 */
const HISTORY_WRITE_TOOL_NAMES = new Set(['write', 'edit', 'multiedit'])
/** 逆向重放还原的文件在 filesChanged 里的标注。 */
const REPLAY_SUFFIX = '（由历史 Edit 参数逆向还原）'
/** patch / fuzzy 逆向替换没通过正向自校验时的 skipped 原因（文件保持原字节不动）。 */
const REASON_REPLAY_VERIFY_FAILED = 'fuzzy 逆向未能自校验通过，未改动'
/** 历史 Write 没有前镜像，合并链和整文件重放都用这一条原因。 */
const REASON_HISTORICAL_WRITE_UNRECOVERABLE = '历史 Write 覆盖前的内容未被记录，无法恢复'
/** 历史 Write 之前对该路径的 read 明确失败于「文件不存在」→ 判定新建、回退时删除，filesChanged 上挂这条标注。 */
const SUFFIX_HISTORICAL_WRITE_PROVEN_NEW = '（历史 Write 经读取失败证据判定为新建，已删除）'

interface HistoricalEditPair {
  oldText: string
  newText: string
}

interface HistoricalWriteCall {
  /** 该次调用在丢弃段里的出现次序，等价于时间 seq */
  order: number
  kind: 'write' | 'edit'
  /** 该次调用的 tool_use id，用于到 Pi artifact 里取同一次调用的 patch。 */
  toolCallId: string
  /** 归一化后的绝对路径 */
  absolute: string
  /** edit 的逐条替换；write 恒为空数组，因为被覆盖内容任何地方都没存 */
  edits: HistoricalEditPair[]
  /**
   * 仅 write：该 Write 之前对同一路径的 read 调用返回了明确的「文件不存在」类失败，
   * 因此可证明这次 Write 是新建而非覆盖 → 回退时可以安全删除该文件。
   */
  provenNew?: boolean
}

/**
 * read 失败文案里「明确表示该路径不存在」的说法。
 * 只有命中这些才算新建证据；权限、超时、二进制、目录等其它失败一律不算，宁可不删。
 */
const READ_ABSENT_PATTERNS = [
  /\bno such file or directory\b/i,
  /\bfile (does not|doesn't) exist\b/i,
  /\bfile not found\b/i,
  /\bpath does not (exist|exist on disk)\b/i,
  /\benoent\b/i,
  /文件不存在/,
  /找不到文件/,
  /该路径不存在/,
]

/** 一条失败的 tool_result 的文本（string 或 [{type:'text',text}] 两种形态都认）。 */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text
        }
        return ''
      })
      .join('\n')
  }
  return ''
}

/** 该失败文案是否明确表示「文件不存在」；无法确认一律返回 false。 */
function isReadAbsentFailure(text: string): boolean {
  if (!text.trim()) return false
  return READ_ABSENT_PATTERNS.some((pattern) => pattern.test(text))
}

function readStringField(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** 复刻 Pi edit.js 的 prepareEditArguments：edits 可能是 JSON 字符串、单个对象，或藏在顶层 oldText/newText。 */
function normalizeEditEdits(input: Record<string, unknown>): HistoricalEditPair[] {
  let edits: unknown = input.edits
  if (typeof edits === 'string') {
    try {
      const parsed: unknown = JSON.parse(edits)
      if (Array.isArray(parsed)) {
        edits = parsed
      } else if (isSingleEditPair(parsed)) {
        edits = [parsed]
      }
    } catch {
      edits = []
    }
  } else if (isSingleEditPair(edits)) {
    edits = [edits]
  }

  const list = Array.isArray(edits) ? [...edits] : []
  const legacyOld = input.oldText
  const legacyNew = input.newText
  if (typeof legacyOld === 'string' && typeof legacyNew === 'string') {
    list.push({ oldText: legacyOld, newText: legacyNew })
  }

  const pairs: HistoricalEditPair[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    // 顶层 old_string/new_string 在多 edit 时是 `--- Edit N ---` 拼接串，只能用逐条字段。
    const oldText = readStringField(record, ['oldText', 'old_string'])
    const newText = record.newText !== undefined || record.new_string !== undefined
      ? readStringField(record, ['newText', 'new_string']) ?? ''
      : undefined
    if (oldText === undefined || newText === undefined) continue
    pairs.push({ oldText, newText })
  }
  return pairs
}

function isSingleEditPair(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.oldText === 'string' && typeof record.newText === 'string'
}

/** 从被丢弃的消息里按出现顺序取出成功的 Write / Edit 调用（配对口径与 exploration-artifacts 一致）。 */
function collectHistoricalWriteCalls(messages: readonly SDKMessage[], cwd: string | undefined): HistoricalWriteCall[] {
  const succeeded = new Set<string>()
  for (const message of messages) {
    if (message.type !== 'user') continue
    const blocks = (message as { message?: { content?: unknown } }).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      const result = block as { type?: string; tool_use_id?: string; is_error?: boolean }
      if (result.type !== 'tool_result' || result.is_error === true) continue
      if (result.tool_use_id) succeeded.add(result.tool_use_id)
    }
  }

  const calls: HistoricalWriteCall[] = []
  // 新建证据（L6）：按消息出现顺序记下「某路径的 read 明确失败于文件不存在」发生在第几条消息，
  // 只有该证据的消息序号早于 Write 的消息序号，才允许把这次 Write 判成新建。
  const readPathById = new Map<string, string>()
  const absentEvidenceAt = new Map<string, number>()
  let messageIndex = -1
  for (const message of messages) {
    messageIndex += 1
    const blocks = (message as { message?: { content?: unknown } }).message?.content
    if (!Array.isArray(blocks)) continue
    if (message.type === 'assistant') {
      for (const block of blocks) {
        const toolUse = block as { type?: string; id?: string; name?: string; input?: unknown }
        if (toolUse.type !== 'tool_use' || !toolUse.id || !toolUse.name) continue
        if (toolUse.name.toLowerCase() !== 'read') continue
        const input = (toolUse.input && typeof toolUse.input === 'object' ? toolUse.input : {}) as Record<string, unknown>
        const rawPath = readStringField(input, ['path', 'file_path', 'filePath'])
        if (!rawPath) continue
        if (!isAbsolute(rawPath) && !cwd) continue
        readPathById.set(toolUse.id, resolve(cwd ?? process.cwd(), rawPath))
      }
      continue
    }
    if (message.type !== 'user') continue
    for (const block of blocks) {
      const result = block as { type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown }
      if (result.type !== 'tool_result' || result.is_error !== true) continue
      const absolute = result.tool_use_id ? readPathById.get(result.tool_use_id) : undefined
      if (!absolute) continue
      if (!isReadAbsentFailure(toolResultText(result.content))) continue
      if (!absentEvidenceAt.has(absolute)) absentEvidenceAt.set(absolute, messageIndex)
    }
  }

  let writeMessageIndex = -1
  for (const message of messages) {
    writeMessageIndex += 1
    if (message.type !== 'assistant') continue
    const blocks = (message as { message?: { content?: unknown } }).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      const toolUse = block as { type?: string; id?: string; name?: string; input?: unknown }
      if (toolUse.type !== 'tool_use' || !toolUse.id || !toolUse.name) continue
      if (!succeeded.has(toolUse.id)) continue
      const kind = HISTORY_WRITE_TOOL_NAMES.has(toolUse.name.toLowerCase())
        ? (toolUse.name.toLowerCase() === 'write' ? 'write' as const : 'edit' as const)
        : undefined
      if (!kind) continue
      const input = (toolUse.input && typeof toolUse.input === 'object' ? toolUse.input : {}) as Record<string, unknown>
      const rawPath = readStringField(input, ['path', 'file_path', 'filePath'])
      if (!rawPath) continue
      if (!isAbsolute(rawPath) && !cwd) continue
      const absolute = resolve(cwd ?? process.cwd(), rawPath)
      const evidenceIndex = kind === 'write' ? absentEvidenceAt.get(absolute) : undefined
      calls.push({
        order: calls.length,
        kind,
        toolCallId: toolUse.id,
        absolute,
        edits: kind === 'edit' ? normalizeEditEdits(input) : [],
        ...(evidenceIndex !== undefined && evidenceIndex < writeMessageIndex ? { provenNew: true } : {}),
      })
    }
  }
  return calls
}

/** 文件的主行尾；CRLF 条数不少就用 CRLF。 */
function dominantLineEnding(content: string): 'LF' | 'CRLF' {
  const crlf = content.split('\r\n').length - 1
  const lf = content.split('\n').length - 1 - crlf
  return crlf > 0 && crlf >= lf ? 'CRLF' : 'LF'
}

function toCRLF(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
}

function toLF(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

/** 非重叠计数；空 needle 直接算不命中，避免把整文件当成命中。 */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) return count
    count += 1
    from = index + needle.length
  }
}

/**
 * 对 manifest 完全没有 committed 条目的文件，用被丢弃消息里的 Edit 参数做 newText → oldText 逆替换。
 *
 * 匹配阶梯（任一级要求「该次调用的全部改动都命中、且各只命中一次」，否则落到下一级）：
 * 1) 精确 newText；2) 按文件主行尾做 LF↔CRLF 转换后的 newText；
 * 3) Pi artifact 里该次调用 toolResult.details.patch 的 unified patch 反解（Pi 的模糊兜底会把落盘字节
 *    改成与入参不同的样子，只有 patch 的 -/+ 行块才是真实落盘内容）；
 * 4) 复刻 Pi 的模糊归一规则（去行尾空白、智能引号/Unicode 连字符/特殊空格转 ASCII）归一后定位，
 *    命中区间扩大成整行后用 oldText 整块替换（对应 widenReplacementsToLines 的逆向）。
 * 四级全失败才记 skipped；同一次调用的多条 edits 必须整链命中才写盘。
 * 历史 Write 一律不猜：无法区分新建与覆盖、被覆盖内容也没存下来，只能记 skipped。
 */
export async function replayHistoricalEdits(input: {
  sessionId: string
  droppedMessages: SDKMessage[]
  /** manifest 里已有 committed 条目的文件（compareKey），这些走快照还原，不在此处猜测。 */
  coveredPaths: Set<string>
  cwd?: string
  /** true 时先清空恢复日志，保证只保留最近一次回退的撤销槽。 */
  resetJournal?: boolean
}): Promise<RestoreFilesAfterMutationResult> {
  const filesChanged: string[] = []
  const skipped = new Map<string, string>()
  const skip = (filePath: string, reason: string): void => {
    if (!skipped.has(filePath)) skipped.set(filePath, reason)
  }

  const journal = input.resetJournal ? [] : loadRestoreJournal(input.sessionId)
  const calls = collectHistoricalWriteCalls(input.droppedMessages, input.cwd)
  // 只有精确与行尾两级都失败才会去读 Pi artifact，因此整轮回退最多读一次、且只读不写。
  const patches = createPiPatchReader(input.sessionId)

  // 同一文件的所有历史调用聚到一起，才能判断「有没有 Write」并整链逆序。
  const byFile = new Map<string, HistoricalWriteCall[]>()
  for (const call of calls) {
    const key = compareKey(call.absolute)
    if (input.coveredPaths.has(key)) continue
    if (hasSkippedPathSegment(call.absolute)) continue
    const list = byFile.get(key)
    if (list) list.push(call)
    else byFile.set(key, [call])
  }

  for (const [, group] of byFile) {
    const absolute = group[0]!.absolute
    const shown = displayPath(absolute, input.cwd)
    try {
      if (group.some((call) => call.kind === 'write')) {
        // 该文件的窗口内事件全是「有读取失败证据的 Write」时，可证明文件是本窗口新建的 → 回退即删除。
        // 混进任何 Edit、或有 Write 拿不到明确的不存在证据，一律照旧进 skipped，绝不删用户文件。
        if (group.every((call) => call.kind === 'write' && call.provenNew === true)) {
          if (existsSync(absolute)) {
            const before = readFileSync(absolute)
            rmSyncWithRetry(absolute, { force: true })
            appendRestoreJournal(input.sessionId, absolute, before, null, journal)
            filesChanged.push(`${shown}${SUFFIX_HISTORICAL_WRITE_PROVEN_NEW}`)
          }
          continue
        }
        skip(shown, '历史 Write 覆盖前的内容未被记录，无法恢复')
        continue
      }
      if (!existsSync(absolute)) {
        skip(shown, '文件已不存在，无法逆向重放历史 Edit')
        continue
      }
      if (statSync(absolute).size > MAX_SNAPSHOT_BYTES) {
        skip(shown, '文件超出快照体积上限，不做逆向重放')
        continue
      }
      if (group.some((call) => call.edits.length === 0)) {
        skip(shown, '历史 Edit 参数不完整，无法逆向重放')
        continue
      }

      const before = readFileSync(absolute)
      const original = before.toString('utf-8')
      let content = original
      let failure = ''
      // 严格按出现序倒着走，前一次反替换的结果就是下一次的当前内容。
      for (const call of [...group].sort((a, b) => b.order - a.order)) {
        const ending = dominantLineEnding(content)
        const located = locateCallReplacements({ content, call, ending, patches })
        if (located) {
          const replaced = applyReplacements(content, located.replacements)
          // patch / fuzzy 两级都是归一化后的匹配，逆向替换未必逐字节可逆：拿同一条 edit、同一套阶梯
          // 正向重放一次，复现不出替换前的内容就整个文件不动，宁缺勿错。
          if (located.level !== 'exact' && !forwardReplayReproduces(replaced, call, content, ending, patches, located.level)) {
            failure = REASON_REPLAY_VERIFY_FAILED
            break
          }
          content = replaced
          continue
        }
        // 阶梯全失败：原文或归一化文本出现多次就是真的歧义，否则是内容又变了。
        const normalizedContent = normalizeForFuzzyMatch(toLF(content))
        failure = call.edits.some((edit) => (
          countOccurrences(content, edit.newText) > 1
          || countOccurrences(normalizedContent, normalizeForFuzzyMatch(toLF(edit.newText))) > 1
        ))
          ? '历史写入，匹配不唯一'
          : '历史写入，之后又被改动'
        break
      }
      if (failure) {
        skip(shown, failure)
        continue
      }

      writeFileSync(absolute, content, 'utf-8')
      appendRestoreJournal(input.sessionId, absolute, before, Buffer.from(content, 'utf-8'), journal)
      filesChanged.push(`${shown}${REPLAY_SUFFIX}`)
    } catch (error) {
      skip(shown, error instanceof Error ? error.message : String(error))
    }
  }

  persistRestoreJournal(input.sessionId, journal)
  return { filesChanged, skipped: [...skipped].map(([filePath, reason]) => ({ filePath, reason })) }
}

/** 一次逆替换在「当前内容」里的位置与要写回的文本。 */
interface ReplayReplacement {
  start: number
  deleteLength: number
  insert: string
}

/** 区间互不重叠才能一次写回（模糊一级的整行区间可能互相覆盖）。 */
function areDisjoint(replacements: ReplayReplacement[]): boolean {
  const sorted = [...replacements].sort((a, b) => a.start - b.start)
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1]!
    if (previous.start + previous.deleteLength > sorted[index]!.start) return false
  }
  return true
}

/**
 * 一次 Edit 调用的四级匹配阶梯。全部改动都唯一命中才返回替换表，否则返回 null。
 * 一二级按单条 edit 定位；三级 patch 覆盖整次调用，因此整调用一次反解；四级按单条 edit 定位。
 * 返回命中的级别：patch / fuzzy 是归一化匹配，调用方还要做一次正向自校验。
 */
type ReplacementLevel = 'exact' | 'patch' | 'fuzzy'

function locateCallReplacements(args: {
  content: string
  call: HistoricalWriteCall
  ending: 'LF' | 'CRLF'
  patches: PiPatchReader
}): { level: ReplacementLevel; replacements: ReplayReplacement[] } | null {
  const { content, call, ending, patches } = args

  // 一级 精确 + 二级 行尾转换
  const exact: ReplayReplacement[] = []
  let exactOnly = true
  for (const edit of call.edits) {
    const found = locateExactOrLineEnding(content, edit, ending)
    if (!found) {
      exactOnly = false
      break
    }
    exact.push(found)
  }
  if (exactOnly && exact.length > 0 && areDisjoint(exact)) return { level: 'exact', replacements: exact }

  // 三级 patch 反解：Pi 的模糊兜底会让落盘字节 ≠ 入参 newText，只有 patch 的 +/- 行块才是真相
  const patch = patches.get(call.toolCallId)
  if (patch) {
    const blocks = parsePatchBlocks(patch)
    if (blocks.length > 0) {
      const viaPatch: ReplayReplacement[] = []
      let ok = true
      for (const block of blocks) {
        const found = locatePatchBlock(content, block, ending)
        if (!found) {
          ok = false
          break
        }
        viaPatch.push(found)
      }
      if (ok && areDisjoint(viaPatch)) return { level: 'patch', replacements: viaPatch }
    }
  }

  // 四级 fuzzy 反解
  const fuzzy: ReplayReplacement[] = []
  for (const edit of call.edits) {
    const found = locateFuzzyLines(content, edit, ending)
    if (!found) return null
    fuzzy.push(found)
  }
  return fuzzy.length > 0 && areDisjoint(fuzzy) ? { level: 'fuzzy', replacements: fuzzy } : null
}

/** 按位置从后往前一次性写回，避免前面的替换挪动后面的下标。 */
function applyReplacements(content: string, replacements: ReplayReplacement[]): string {
  let result = content
  for (const item of [...replacements].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, item.start) + item.insert + result.slice(item.start + item.deleteLength)
  }
  return result
}

/**
 * 自校验：把逆向替换后的内容当起点，用同一条 edit、同一套匹配阶梯正向重放（oldText → newText），
 * 要求复现替换前的内容。复现不了（含正向定位歧义）就返回 false，由调用方保持原字节不动。
 *
 * 判定口径：
 * - patch 级：逆向用的就是 patch 的 +/- 行块，正向必须逐字节复现，否则放弃。
 * - fuzzy 级：Pi 落盘写的是「归一化之后」的字节（智能引号、NBSP、行尾空白都可能已被归一），
 *   逐字节复现先天做不到；因此要求归一化后逐字节相同，并且结构量（BOM 有无、CRLF 条数、
 *   行数、结尾有无换行）完全一致——归一化掩盖不了的任何差异都算自校验失败。
 */
function forwardReplayReproduces(
  reverted: string,
  call: HistoricalWriteCall,
  expected: string,
  ending: 'LF' | 'CRLF',
  patches: PiPatchReader,
  level: 'patch' | 'fuzzy',
): boolean {
  const candidates: ReplayReplacement[][] = []

  // 一二级：精确 oldText，必要时按文件主行尾转换
  const exact: ReplayReplacement[] = []
  let exactOnly = true
  for (const edit of call.edits) {
    const found = locateForwardExactOrLineEnding(reverted, edit, ending)
    if (!found) {
      exactOnly = false
      break
    }
    exact.push(found)
  }
  if (exactOnly && exact.length > 0 && areDisjoint(exact)) candidates.push(exact)

  // 三级：patch 的 - 行块正向换回 + 行块
  const patch = patches.get(call.toolCallId)
  const blocks = patch ? parsePatchBlocks(patch) : []
  const viaPatch: ReplayReplacement[] = []
  let patchOk = blocks.length > 0
  for (const block of blocks) {
    const found = locateForwardPatchBlock(reverted, block, ending)
    if (!found) {
      patchOk = false
      break
    }
    viaPatch.push(found)
  }
  if (patchOk && areDisjoint(viaPatch)) candidates.push(viaPatch)

  // 四级：归一化定位 oldText，整行区间写回 newText
  const fuzzy: ReplayReplacement[] = []
  let fuzzyOk = true
  for (const edit of call.edits) {
    const found = locateForwardFuzzyLines(reverted, edit, ending)
    if (!found) {
      fuzzyOk = false
      break
    }
    fuzzy.push(found)
  }
  if (fuzzyOk && fuzzy.length > 0 && areDisjoint(fuzzy)) candidates.push(fuzzy)

  return candidates.some((replacements) => {
    const replayed = applyReplacements(reverted, replacements)
    if (replayed === expected) return true
    if (level !== 'fuzzy') return false
    return sameStructure(replayed, expected)
      && normalizeForFuzzyMatch(toLF(replayed)) === normalizeForFuzzyMatch(toLF(expected))
  })
}

/** 归一化比较之外还要盯住的结构量：BOM 有无、CRLF 条数、行数、结尾换行。 */
function sameStructure(left: string, right: string): boolean {
  const crlfOf = (text: string): number => text.split('\r\n').length - 1
  return (
    left.startsWith('\uFEFF') === right.startsWith('\uFEFF')
    && crlfOf(left) === crlfOf(right)
    && left.split('\n').length === right.split('\n').length
    && left.endsWith('\n') === right.endsWith('\n')
  )
}

/** 正向一二级：精确 oldText 命中一次，命中 0 次时按文件主行尾转换后再试一次。 */
function locateForwardExactOrLineEnding(
  content: string,
  edit: HistoricalEditPair,
  ending: 'LF' | 'CRLF',
): ReplayReplacement | null {
  const index = content.indexOf(edit.oldText)
  if (index >= 0) {
    if (content.indexOf(edit.oldText, index + edit.oldText.length) >= 0) return null
    return { start: index, deleteLength: edit.oldText.length, insert: edit.newText }
  }
  const oldText = ending === 'CRLF' ? toCRLF(edit.oldText) : toLF(edit.oldText)
  if (!oldText || oldText === edit.oldText) return null
  const convertedIndex = content.indexOf(oldText)
  if (convertedIndex < 0) return null
  if (content.indexOf(oldText, convertedIndex + oldText.length) >= 0) return null
  const newText = ending === 'CRLF' ? toCRLF(edit.newText) : toLF(edit.newText)
  return { start: convertedIndex, deleteLength: oldText.length, insert: newText }
}

/** 正向三级：在当前内容里按行找 - 行块（恰好整行出现一次），用 + 行块整块替换；纯新增行块正向无从定位。 */
function locateForwardPatchBlock(content: string, block: PatchBlock, ending: 'LF' | 'CRLF'): ReplayReplacement | null {
  if (block.minus.length === 0) return null
  const joiner = ending === 'CRLF' ? '\r\n' : '\n'
  const needle = block.minus.join(joiner)
  if (!needle) return null
  let count = 0
  let start = -1
  let from = 0
  for (;;) {
    const index = content.indexOf(needle, from)
    if (index < 0) break
    const atLineStart = index === 0 || content[index - 1] === '\n'
    const after = index + needle.length
    const atLineEnd = after >= content.length || content[after] === '\n'
    if (atLineStart && atLineEnd) {
      count += 1
      start = index
    }
    from = index + needle.length
  }
  if (count !== 1) return null
  const insert = block.plus.join(joiner)
  if (block.plus.length > 0) return { start, deleteLength: needle.length, insert }
  // - 行块是命令删掉的行，正向要把这些行连同行尾一起吃掉。
  let deleteLength = needle.length
  if (content[start + deleteLength] === '\r') deleteLength += 1
  if (content[start + deleteLength] === '\n') deleteLength += 1
  return { start, deleteLength, insert }
}

/** 正向四级：按 Pi 归一规则定位 oldText（必须恰好命中一次），命中区间扩大成整行后写回 newText 整块。 */
function locateForwardFuzzyLines(
  content: string,
  edit: HistoricalEditPair,
  ending: 'LF' | 'CRLF',
): ReplayReplacement | null {
  const lfContent = toLF(content)
  const needle = normalizeForFuzzyMatch(toLF(edit.oldText))
  if (!needle) return null
  const normalized = normalizeForFuzzyMatch(lfContent)
  const hit = normalized.indexOf(needle)
  if (hit < 0) return null
  if (normalized.indexOf(needle, hit + needle.length) >= 0) return null

  const normalizedLines = normalized.split('\n')
  const rawLines = lfContent.split('\n')
  if (normalizedLines.length !== rawLines.length) return null

  const normalizedStarts = lineStartOffsets(normalized)
  const startLine = lineIndexOfStarts(normalizedStarts, hit)
  const endLine = lineIndexOfStarts(normalizedStarts, hit + needle.length - 1)

  const offsets = lineStartOffsets(content)
  const start = offsets[startLine]
  const rangeEnd = offsets[endLine + 1] ?? content.length
  if (start === undefined || rangeEnd === undefined || rangeEnd <= start) return null
  const joiner = ending === 'CRLF' ? '\r\n' : '\n'
  const newLines = toLF(edit.newText).split('\n')
  const trailing = content.slice(start, rangeEnd).endsWith('\n') ? joiner : ''
  return { start, deleteLength: rangeEnd - start, insert: `${newLines.join(joiner)}${trailing}` }
}

/** 一二级：精确 newText 命中一次，命中 0 次时按文件主行尾转换后再试一次。 */
function locateExactOrLineEnding(
  content: string,
  edit: HistoricalEditPair,
  ending: 'LF' | 'CRLF',
): ReplayReplacement | null {
  const index = content.indexOf(edit.newText)
  if (index >= 0) {
    // 命中多处不算数，宁可整个文件放弃。
    return content.indexOf(edit.newText, index + edit.newText.length) >= 0
      ? null
      : { start: index, deleteLength: edit.newText.length, insert: edit.oldText }
  }
  const newText = ending === 'CRLF' ? toCRLF(edit.newText) : toLF(edit.newText)
  if (!newText || newText === edit.newText) return null
  const convertedIndex = content.indexOf(newText)
  if (convertedIndex < 0) return null
  if (content.indexOf(newText, convertedIndex + newText.length) >= 0) return null
  const oldText = ending === 'CRLF' ? toCRLF(edit.oldText) : toLF(edit.oldText)
  return { start: convertedIndex, deleteLength: newText.length, insert: oldText }
}

/** 复刻 Pi edit-diff.js 的 normalizeForFuzzyMatch：逐行去行尾空白 + NFKC + 引号/连字符/空格转 ASCII。 */
function normalizeForFuzzyMatch(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .normalize('NFKC')
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'")
    .replace(/[\u2010-\u2015\u2212\uFB29]/g, '-')
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
}

/** 内容里每一行的起始偏移（含末尾虚拟行），用于把行号换算成下标。 */
function lineStartOffsets(content: string): number[] {
  const offsets = [0]
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === '\n') offsets.push(index + 1)
  }
  return offsets
}

/** 归一化文本（按 '\n' 分行）里 offset 落在第几行。 */
function lineIndexOfStarts(starts: number[], offset: number): number {
  let line = 0
  for (let index = 0; index < starts.length; index += 1) {
    if (starts[index]! <= offset) line = index
    else break
  }
  return line
}

/**
 * 四级：按 Pi 的归一规则定位 newText（归一化后必须恰好命中一次），
 * 命中区间扩大成整行（对应 widenReplacementsToLines），用 oldText 整块替换那几行。
 */
function locateFuzzyLines(
  content: string,
  edit: HistoricalEditPair,
  ending: 'LF' | 'CRLF',
): ReplayReplacement | null {
  const lfContent = toLF(content)
  const needle = normalizeForFuzzyMatch(toLF(edit.newText))
  if (!needle) return null
  const normalized = normalizeForFuzzyMatch(lfContent)
  const hit = normalized.indexOf(needle)
  if (hit < 0) return null
  if (normalized.indexOf(needle, hit + needle.length) >= 0) return null

  const normalizedLines = normalized.split('\n')
  const rawLines = lfContent.split('\n')
  // 归一化理论上不改行数；真变了就放弃这一级，不拿行号去赌。
  if (normalizedLines.length !== rawLines.length) return null

  const normalizedStarts = lineStartOffsets(normalized)
  const startLine = lineIndexOfStarts(normalizedStarts, hit)
  const endLine = lineIndexOfStarts(normalizedStarts, hit + needle.length - 1)

  // 行号换算回原始内容的下标（原始行尾原样保留），区间整行替换。
  const offsets = lineStartOffsets(content)
  const start = offsets[startLine]
  const rangeEnd = offsets[endLine + 1] ?? content.length
  if (start === undefined || rangeEnd === undefined || rangeEnd <= start) return null
  const joiner = ending === 'CRLF' ? '\r\n' : '\n'
  const oldLines = toLF(edit.oldText).split('\n')
  const trailing = content.slice(start, rangeEnd).endsWith('\n') ? joiner : ''
  return { start, deleteLength: rangeEnd - start, insert: `${oldLines.join(joiner)}${trailing}` }
}

/** unified patch 里一个 hunk 的增删行块。 */
interface PatchBlock {
  minus: string[]
  plus: string[]
}

/**
 * 解析 unified patch 的 hunk，取每个 hunk 的 - 行块与 + 行块。
 * 只接受「增删行在一个 hunk 里连续」且行数与 hunk 头对得上的简单形态；
 * 被上下文行切开、行数对不上、没有 + 行块（无法定位）都算该 patch 不可用（返回空数组）。
 */
function parsePatchBlocks(patch: string): PatchBlock[] {
  const lines = toLF(patch).split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const blocks: PatchBlock[] = []

  interface HunkState {
    oldLines: number
    newLines: number
    context: number
    minus: string[]
    plus: string[]
    /** 0 = 还没出现增删行，1 = 正在增删，2 = 增删后又出现上下文行（再出现增删就不连续了）。 */
    phase: 0 | 1 | 2
    broken: boolean
  }
  let hunk: HunkState | null = null
  let broken = false

  const flush = (): void => {
    if (!hunk) return
    const countsMatch = hunk.minus.length + hunk.context === hunk.oldLines && hunk.plus.length + hunk.context === hunk.newLines
    if (hunk.broken || !countsMatch || hunk.plus.length === 0) broken = true
    else blocks.push({ minus: hunk.minus, plus: hunk.plus })
    hunk = null
  }

  for (const line of lines) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    if (header) {
      flush()
      hunk = {
        oldLines: header[1] === undefined ? 1 : Number(header[1]),
        newLines: header[2] === undefined ? 1 : Number(header[2]),
        context: 0,
        minus: [],
        plus: [],
        phase: 0,
        broken: false,
      }
      continue
    }
    if (!hunk) continue
    if (line.startsWith('\\')) continue
    const marker = line[0]
    if (marker === '-') {
      if (hunk.phase === 2) hunk.broken = true
      hunk.phase = 1
      hunk.minus.push(line.slice(1))
    } else if (marker === '+') {
      if (hunk.phase === 2) hunk.broken = true
      hunk.phase = 1
      hunk.plus.push(line.slice(1))
    } else {
      // 上下文行（含被剥掉前导空格后的空行）；出现在增删行之后就说明这个 hunk 不止一组改动。
      hunk.context += 1
      if (hunk.phase === 1) hunk.phase = 2
    }
  }
  flush()

  return broken ? [] : blocks
}

/**
 * 三级：在当前内容里按行找 + 行块（必须恰好整行出现一次），用 - 行块整块替换。
 * 找不到、出现多次、或命中位置不是整行边界都算这一级不命中。
 */
function locatePatchBlock(content: string, block: PatchBlock, ending: 'LF' | 'CRLF'): ReplayReplacement | null {
  if (block.plus.length === 0) return null
  const joiner = ending === 'CRLF' ? '\r\n' : '\n'
  const needle = block.plus.join(joiner)
  if (!needle) return null
  let count = 0
  let start = -1
  let from = 0
  for (;;) {
    const index = content.indexOf(needle, from)
    if (index < 0) break
    const atLineStart = index === 0 || content[index - 1] === '\n'
    const after = index + needle.length
    const atLineEnd = after >= content.length || content[after] === '\n'
    if (atLineStart && atLineEnd) {
      count += 1
      start = index
    }
    from = index + needle.length
  }
  if (count !== 1) return null

  const insert = block.minus.join(joiner)
  if (block.minus.length > 0) return { start, deleteLength: needle.length, insert }
  // + 行块是命令新增的行，反解要把这些行连同行尾一起吃掉。
  let deleteLength = needle.length
  if (content[start + deleteLength] === '\r') deleteLength += 1
  if (content[start + deleteLength] === '\n') deleteLength += 1
  return { start, deleteLength, insert }
}

interface PiPatchReader {
  get(toolCallId: string): string | undefined
}

/** 懒加载地读会话 Pi artifact 建 toolCallId → patch 索引；只在前三级失败后才真正读，且只读不写。 */
function createPiPatchReader(sessionId: string): PiPatchReader {
  let index: Map<string, string> | null = null
  return {
    get(toolCallId: string): string | undefined {
      if (!index) index = loadPiEditPatches(sessionId)
      return index.get(toolCallId)
    },
  }
}

/**
 * 从会话 Pi artifact（sdk-config/sessions/*.jsonl）里取每次 Edit 调用的 patch。
 * 只认 `type === 'message'` 且 `message.role === 'toolResult'` 的行（compaction / context_edit
 * 内嵌的 toolCall 文本不算真调用）；artifact 路径走 resolvePiSessionFile，数据目录搬家也认得。
 * 读不到、结构不认识、patch 为空都静默返回空表，交给 fuzzy 一级。
 */
function loadPiEditPatches(sessionId: string): Map<string, string> {
  const patches = new Map<string, string>()
  try {
    const indexPath = getAgentSessionsIndexPath()
    const metaIndex = readJsonFileSafe<{ sessions?: Array<{ id?: string; piSessionFile?: string }> }>(indexPath)
    const stored = metaIndex?.sessions?.find((item) => item?.id === sessionId)?.piSessionFile
    const artifact = resolvePiSessionFile(stored)
    if (!artifact || !existsSync(artifact)) return patches
    const text = readFileSync(artifact, 'utf-8')
    let cursor = 0
    while (cursor < text.length) {
      const next = text.indexOf('\n', cursor)
      const line = next < 0 ? text.slice(cursor) : text.slice(cursor, next)
      cursor = next < 0 ? text.length : next + 1
      if (!line.trim()) continue
      let entry: unknown
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      const record = entry as Record<string, unknown> | null
      if (!record || record.type !== 'message') continue
      const message = record.message as Record<string, unknown> | undefined
      if (message?.role !== 'toolResult') continue
      // toolResult 的字段可能是平铺在 entry 上，也可能挂在 message 上，两种形状都认。
      const toolCallId = typeof record.toolCallId === 'string'
        ? record.toolCallId
        : (typeof message.toolCallId === 'string' ? message.toolCallId : '')
      if (!toolCallId) continue
      const details = (record.details ?? message.details) as { patch?: unknown } | undefined
      if (typeof details?.patch === 'string' && details.patch.length > 0) patches.set(toolCallId, details.patch)
    }
  } catch (error) {
    console.warn(`[历史 Edit] 读取 Pi artifact 失败，跳过 patch 兜底 (${sessionId}):`, error)
  }
  return patches
}

/**
 * 恢复日志单槽：同一文件在同一次回退里只留一条撤销槽。
 *
 * - `blob/existed` 取**第一条**被 append 的记录。还原按 seq 降序往前推，第一条就是时间上最新那次写入，
 *   它的 `contentBefore` 才是「回退之前的文件状态」，也就是撤销要原样写回的内容；后续同文件记录不得覆盖。
 * - `afterBlob/afterExisted` 取**最后一条**记录，也就是还原链最后一次落盘的结果。同一文件有多条记录时
 *   （例如一轮里 Edit 两次），前一条写回的内容只是中间态；漂移校验必须拿回退完成后的最终内容比对，
 *   否则会把「还原自己的最后一步」误判成「回退之后文件又被改动」，撤销对这类文件静默失效。
 */
function appendRestoreJournal(
  sessionId: string,
  absolute: string,
  contentBefore: Buffer | null,
  contentAfter: Buffer | null,
  journal: RestoreJournalRecord[],
): void {
  const key = compareKey(absolute)
  const existing = journal.find((entry) => compareKey(entry.filePath) === key)
  if (existing) {
    // 调用顺序是位置降序（链从最晚那一步往回走），所以每一步的新状态总是插在 steps 头部，
    // 插完再按位置升序重编号，steps[0] 始终是本次回退的最终落点。
    const steps = existing.steps ?? []
    const blob = contentAfter ? writeBlob(sessionId, contentAfter) : undefined
    steps.unshift({ seq: 0, existed: contentAfter !== null, ...(blob ? { blob } : {}) })
    existing.steps = steps.map((step, index) => ({ ...step, seq: index }))
    if (contentAfter) existing.afterBlob = writeBlob(sessionId, contentAfter)
    else delete existing.afterBlob
    existing.afterExisted = contentAfter !== null
    return
  }
  const firstStepBlob = contentAfter ? writeBlob(sessionId, contentAfter) : undefined
  journal.push({
    seq: journal.length,
    filePath: absolute,
    existed: contentBefore !== null,
    ...(contentBefore ? { blob: writeBlob(sessionId, contentBefore) } : {}),
    ...(contentAfter ? { afterBlob: writeBlob(sessionId, contentAfter) } : {}),
    afterExisted: contentAfter !== null,
    // 窗口内第一步（也就是最晚那条记录的前镜像）也逐步记下来，撤销才能回到中间步。
    steps: [{ seq: 0, existed: contentAfter !== null, ...(firstStepBlob ? { blob: firstStepBlob } : {}) }],
  })
}

/** 这份恢复日志里可用的「窗口内中间步」步序号（不含 steps[0]，那一步就是当前回退落点）。 */
export function restoreJournalAvailableSteps(sessionId: string): number[] {
  const steps = new Set<number>()
  for (const entry of loadRestoreJournal(sessionId)) {
    for (const step of entry.steps ?? []) {
      if (step.seq > 0) steps.add(step.seq)
    }
  }
  return [...steps].sort((a, b) => a - b)
}

/** 正向重放恢复日志，把文件写回回退之前的状态；重放完即清空该日志。 */
export async function replayRestoreJournal(input: {
  sessionId: string
  cwd?: string
  /**
   * 只回到窗口内的某一步（`restoreJournalAvailableSteps` 给的步序号），而不是回到回退前。
   * 这一步不消费撤销槽：日志留着、只把该文件的「回退后状态」基准挪到这一步，
   * 于是之后仍然可以整份撤销回回退前，漂移校验照旧保护用户后来的手工改动。
   */
  toStep?: number
}): Promise<RestoreFilesAfterMutationResult & { availableSteps: number[] }> {
  const entries = loadRestoreJournal(input.sessionId)
  const availableSteps = restoreJournalAvailableSteps(input.sessionId)
  const filesChanged: string[] = []
  const skipped = new Map<string, string>()
  const toStep = input.toStep

  for (const entry of entries) {
    const absolute = resolve(entry.filePath)
    const shown = displayPath(absolute, input.cwd)
    try {
      // 漂移校验：文件必须还停在回退之后的状态，否则说明回退后又被动过，撤销不擅自覆盖。
      if (entry.afterExisted === undefined) {
        skipped.set(shown, '恢复日志缺少回退后的状态，无法安全写回')
        continue
      }
      const afterPath = blobPath(input.sessionId, entry.afterBlob)
      const nowExists = existsSync(absolute)
      const drifted = entry.afterExisted
        ? !nowExists || (afterPath ? !contentMatchesBlob(absolute, afterPath) : false)
        : nowExists
      if (drifted) {
        skipped.set(shown, '回退之后文件又被改动')
        continue
      }

      if (toStep !== undefined) {
        const step = (entry.steps ?? []).find((item) => item.seq === toStep)
        if (!step) {
          skipped.set(shown, `该文件没有第 ${toStep} 步可回（这一步不在本次窗口的中间步里，或恢复日志是旧格式）`)
          continue
        }
        if (!step.existed || !step.blob) {
          if (nowExists) rmSyncWithRetry(absolute, { force: true })
          entry.afterBlob = undefined
          delete entry.afterBlob
          entry.afterExisted = false
        } else {
          const content = readBlob(input.sessionId, step.blob)
          if (!content) {
            skipped.set(shown, `第 ${toStep} 步的内容已缺失`)
            continue
          }
          const parent = dirname(absolute)
          if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
          writeFileSync(absolute, content)
          entry.afterBlob = step.blob
          entry.afterExisted = true
        }
        filesChanged.push(shown)
        continue
      }

      if (!entry.existed) {
        if (nowExists) rmSyncWithRetry(absolute, { force: true })
        filesChanged.push(shown)
        continue
      }
      const content = readBlob(input.sessionId, entry.blob)
      if (!content) {
        skipped.set(shown, '恢复前内容已缺失')
        continue
      }
      const parent = dirname(absolute)
      if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
      writeFileSync(absolute, content)
      filesChanged.push(shown)
    } catch (error) {
      if (!skipped.has(shown)) skipped.set(shown, error instanceof Error ? error.message : String(error))
    }
  }

  if (toStep === undefined) {
    persistRestoreJournal(input.sessionId, [])
    releaseConsumedMarks(input.sessionId)
    // 撤销完成是一个安全回收时机：异常中断留下的「已消费但不再可能被引用」的残留在这里清掉。
    // 刚被 releaseConsumedMarks 释放的那批已经不再是「已消费」，不会被删，可重复回退（L8）不受影响。
    pruneConsumedSnapshotRecords(input.sessionId)
  } else {
    // 只回到中间步：保留撤销槽与日志，把每个文件的基准挪到它现在的内容，之后仍可整份撤销。
    persistRestoreJournal(input.sessionId, entries)
    pruneConsumedSnapshotRecords(input.sessionId)
  }
  removeOrphanBlobs(input.sessionId, loadSnapshotState(input.sessionId))
  return {
    filesChanged,
    skipped: [...skipped].map(([filePath, reason]) => ({ filePath, reason })),
    availableSteps,
  }
}

/** 撤销回退时清掉「已被这次回退消费」的标记，让这批记录重新可被回退（可重复回退的关键一步）。 */
function releaseConsumedMarks(sessionId: string): void {
  const state = loadSnapshotState(sessionId)
  let changed = false
  for (const record of state.records) {
    if (!record.consumedByRewind) continue
    delete record.consumedByRewind
    delete record.consumedByCut
    changed = true
  }
  if (changed) persistManifest(sessionId, state)
}

/** 清空恢复日志（撤销不可用或撤销完成后调用）。 */
export function clearRestoreJournal(sessionId: string): void {
  persistRestoreJournal(sessionId, [])
  releaseConsumedMarks(sessionId)
  removeOrphanBlobs(sessionId, loadSnapshotState(sessionId))
}

/** 合并链里某一步的 tool_call 位置取不到时，该文件的补充说明。 */
const NOTE_UNKNOWN_POSITION = '部分记录找不到对应的 tool_call 位置，位置未知，按记录顺序合并'
/** 链停在中间步（更早的前镜像没能取到）时，可达前镜像另存位置的前缀。 */
const NOTE_CHAIN_STOPPED = '合并链停在这一步，更早那几步的前镜像可从这里取回：'

/**
 * 全局位置轴：tool_call 在整份会话 JSONL 里的出现序号。
 *
 * 回退发生在消息截断之后，因此「磁盘上剩下的保留段 + 本轮丢弃段」拼起来正好是原来的顺序；
 * 历史 Edit 事件（来自丢弃段）与 manifest 记录（靠各自 toolCallId）都落到这条轴上，
 * 才能判定「谁先谁后」，不再靠「重放优先 → shell 兜底」猜顺序。
 */
/**
 * 位置轴：tool_call_id → 位置序号，外加「每个位置所在消息自带的墙上时间」（`_createdAt`，缺失填 NaN）。
 * 位置序号用来给记录排序；时间轴用来给「tool_call_id 找不到位置」的记录做区间夹逼。
 */
function buildToolCallAxis(
  sessionId: string,
  droppedMessages: readonly SDKMessage[],
): { positions: Map<string, number>; axisTimes: number[] } {
  const ids: string[] = []
  const times: number[] = []
  const collect = (messages: readonly SDKMessage[]): void => {
    for (const message of messages) {
      if (message.type !== 'assistant') continue
      const blocks = (message as { message?: { content?: unknown } }).message?.content
      if (!Array.isArray(blocks)) continue
      const raw = (message as { _createdAt?: unknown })._createdAt
      const time = typeof raw === 'number' && Number.isFinite(raw) ? raw : NaN
      for (const block of blocks) {
        const toolUse = block as { type?: string; id?: string }
        if (toolUse.type === 'tool_use' && typeof toolUse.id === 'string' && toolUse.id) {
          ids.push(toolUse.id)
          times.push(time)
        }
      }
    }
  }
  try {
    const file = getAgentSessionMessagesPath(sessionId)
    if (existsSync(file) && statSync(file).size <= MAX_SNAPSHOT_BYTES) {
      const retained: SDKMessage[] = []
      for (const line of readFileSync(file, 'utf-8').split('\n')) {
        const trimmed = line.trim()
        // 只有可能出现 tool_use 的行才值得 JSON.parse，避免为整份大会话 JSONL 做无谓解析。
        if (!trimmed || !trimmed.includes('"tool_use"')) continue
        try {
          retained.push(JSON.parse(trimmed) as SDKMessage)
        } catch {
          // 损坏行忽略，位置轴缺几位不影响其余记录排序
        }
      }
      collect(retained)
    }
  } catch (error) {
    console.warn(`[文件快照] 读取会话消息取 tool_call 位置失败 (${sessionId}):`, error)
  }
  collect(droppedMessages)
  const positions = new Map<string, number>()
  ids.forEach((id, index) => {
    if (!positions.has(id)) positions.set(id, index)
  })
  return { positions, axisTimes: times }
}

/**
 * 位置未知记录的夹逼区间：拿它落盘的时间和位置轴上的消息时间比，
 * 返回它可能被放到的插入位区间 `[lo, hi]`；轴上完全没有可解析时间时返回 null（只能落最早一侧）。
 */
export function bracketUnknownPosition(
  axisTimes: readonly number[],
  committedAt: number | undefined,
): { lo: number; hi: number } | null {
  if (typeof committedAt !== 'number' || !Number.isFinite(committedAt)) return null
  let lo = 0
  let hi = 0
  let sawAny = false
  for (let index = 0; index < axisTimes.length; index += 1) {
    const time = axisTimes[index] ?? NaN
    if (!Number.isFinite(time)) continue
    sawAny = true
    if (time <= committedAt) lo = index + 1
  }
  hi = lo
  for (let index = lo; index < axisTimes.length; index += 1) {
    if (Number.isFinite(axisTimes[index])) {
      hi = index
      break
    }
  }
  if (!sawAny) return null
  return { lo, hi: Math.max(hi, lo) }
}

/** 单个历史 Edit 调用的单次 newText → oldText 逆替换（合并链上的一步）。 */
function revertOneHistoricalCall(args: {
  absolute: string
  call: HistoricalWriteCall
  patches: PiPatchReader
  /** 合并链认定的「这一步开始时的文件内容」；没有就直接读磁盘（保守不覆回时磁盘并不等于链上状态）。 */
  content?: Buffer
}): { ok: true; content: string } | { ok: false; reason: string } {
  const source = args.content ?? readFileSync(args.absolute)
  if (source.length > MAX_SNAPSHOT_BYTES) return { ok: false, reason: '文件超出快照体积上限，不做逆向重放' }
  if (args.call.edits.length === 0) return { ok: false, reason: '历史 Edit 参数不完整，无法逆向重放' }
  const original = source.toString('utf-8')
  const ending = dominantLineEnding(original)
  const located = locateCallReplacements({ content: original, call: args.call, ending, patches: args.patches })
  if (located) {
    const replaced = applyReplacements(original, located.replacements)
    // patch / fuzzy 是归一化匹配，逆向未必逐字节可逆：正向复现不出来就不动这个文件（与整链重放同一口径）。
    if (located.level !== 'exact' && !forwardReplayReproduces(replaced, args.call, original, ending, args.patches, located.level)) {
      return { ok: false, reason: REASON_REPLAY_VERIFY_FAILED }
    }
    return { ok: true, content: replaced }
  }
  const normalizedContent = normalizeForFuzzyMatch(toLF(original))
  const ambiguous = args.call.edits.some((edit) => (
    countOccurrences(original, edit.newText) > 1
    || countOccurrences(normalizedContent, normalizeForFuzzyMatch(toLF(edit.newText))) > 1
  ))
  return { ok: false, reason: ambiguous ? '历史写入，匹配不唯一' : '历史写入，之后又被改动' }
}

/** 还原链里 Write/Edit 那一步的结果。 */
type WriteStepOutcome =
  | { status: 'restored'; shown: string; absolute: string; before: Buffer | null; after: Buffer | null }
  | { status: 'noop'; shown: string }
  | { status: 'skipped'; shown: string; reason: string }

/**
 * 把边界（保留的最后一轮）之后的改动按位置倒序还原。
 *
 * 同一个文件在这段窗口里可能既被 Write/Edit 改过、又被命令改过、还落在被丢弃消息的历史 Edit 里：
 * 三类事件不再各走各的通路，而是合成**同一条按位置升序的事件链**，还原目标 = 链上最早那份前镜像。
 * 位置键 = tool_call 在整份会话 JSONL 里的出现序号（manifest 记录靠 toolCallId 落轴、历史 Edit 事件天然在这条轴上），
 * manifest 自身的 seq 只作同一位置内的次级键；tool id 找不到对应消息的记录退化成按 seq 排，并在该文件说明里写明位置未知。
 * hash 只剩两个用途：撤销 journal 的漂移校验，以及还原前判断文件是否仍是「这一步认定的还原后状态」——
 * 不是就跳过该文件并上报，绝不再拿跨阶段 hash 猜两段改动连不连续。
 */
export async function restoreFilesAfterMutation(
  input: RestoreFilesAfterMutationInput,
): Promise<RestoreFilesAfterMutationResult> {
  const state = loadSnapshotState(input.sessionId)

  let boundary = -1
  for (const record of state.records) {
    if (!record.committed) continue
    if (!record.assistantUuid || !input.retainedAssistantUuids.has(record.assistantUuid)) continue
    boundary = Math.max(boundary, record.seq)
  }

  /**
   * 切点指纹：被消费记录只在「同一个切点」才允许重放。
   * 同一个 assistantMessageUuid 回退两次 → 保留消息集合一致 → 指纹一致 → 重放同一次还原；
   * 换个切点回退则指纹不同，那些已被上一次回退消费掉的记录不会被重复套用。
   */
  const cut = createHash('sha1').update([...input.retainedAssistantUuids].sort().join('\n')).digest('hex')
  /** 该记录能不能参与本次回退：没被消费过，或者被同一切点消费过（可重放）。 */
  const eligibleForRewind = (record: FileSnapshotRecord): boolean =>
    !record.consumedByRewind || record.consumedByCut === cut

  const targets = state.records
    .filter((record) => record.committed && !isShellSnapshotRecord(record) && record.seq > boundary && eligibleForRewind(record))
    .sort((a, b) => b.seq - a.seq)

  // manifest 里有 committed 条目的文件一律走快照还原，逆向重放只接管完全没条目的文件。
  const coveredPaths = new Set(
    state.records
      .filter((record) => record.committed && !isShellSnapshotRecord(record))
      .map((record) => compareKey(resolve(record.filePath))),
  )
  // 命令快照（Bash / PowerShell）排在 Write/Edit 快照与历史 Edit 重放之后处理。
  const shellRecords = state.records
    .filter((record) => isShellSnapshotRecord(record) && record.committed && record.seq > boundary && eligibleForRewind(record))

  const filesChanged: string[] = []
  // 同一文件可能被多条记录反复还原，显示路径只报一次。
  const pushChanged = (shown: string): void => {
    if (!filesChanged.includes(shown)) filesChanged.push(shown)
  }
  const skipped = new Map<string, string>()
  const skip = (filePath: string, reason: string): void => {
    if (!skipped.has(filePath)) skipped.set(filePath, reason)
  }
  /** 链的补充说明（位置未知、更早那几步的可取回路径）挂在同一条原因后面，别被「同文件只报一次」的去噪吃掉。 */
  const appendSkip = (filePath: string, note: string): void => {
    const existing = skipped.get(filePath)
    if (existing === undefined) {
      skipped.set(filePath, note)
      return
    }
    if (existing.includes(note)) return
    // 原原因末尾常带「（xxx）」这种限定说明，补充说明插在它前面读起来才顺。
    const tail = existing.endsWith('）') ? existing.lastIndexOf('（') : -1
    skipped.set(filePath, tail > 0
      ? `${existing.slice(0, tail)}；${note}）`
      : `${existing}；${note}`)
  }

  // 恢复日志只保留最近一次回退的撤销槽，每次回退先清空；带撤销版本时同时落该版本自己的日志文件。
  const journal: RestoreJournalRecord[] = []
  const rewindUndoId = input.rewindUndoId ?? activeRewindUndoIds.get(input.sessionId)
  persistRestoreJournal(input.sessionId, journal, rewindUndoId)

  /** tool_call 在整份 JSONL 里的出现序号；历史 Edit 事件与 manifest 记录都靠它排到同一条轴上。 */
  const { positions, axisTimes } = buildToolCallAxis(input.sessionId, input.droppedMessages ?? [])
  /** 记录落到位置轴上的位置；找不到对应消息（老记录、消息里没这段 tool_use）返回 null。 */
  const positionOf = (toolCallId: string): number | null => positions.get(toolCallId) ?? null
  /**
   * 位置找不到时的兜底落点：用记录落盘时间 `committedAt` 与轴上的消息时间做区间夹逼，
   * 夹得住就落到区间下界（比「一律排最早侧」更贴近真实位置），夹不住（无可解析时间）才回 null。
   * 同时把夹逼到的区间记下来，供「位置未知」那条说明核对。
   */
  const bracketOf = (committedAt: number | undefined): { pos: number | null; note: string | null } => {
    const bracket = bracketUnknownPosition(axisTimes, committedAt)
    if (!bracket) return { pos: null, note: null }
    const range = bracket.lo === bracket.hi
      ? `第 ${bracket.lo} 条 tool_call 之后`
      : `第 ${bracket.lo}~${bracket.hi} 条 tool_call 之间`
    return { pos: bracket.lo, note: `已夹逼到${range}` }
  }
  /** tool_call id 找不到位置时的落点：能用 committedAt 夹逼就夹到区间下界，否则 null（排到最早一侧）。 */
  const posOrBracket = (toolCallId: string | undefined, committedAt: number | undefined): { pos: number | null; note?: string } => {
    const known = toolCallId ? positions.get(toolCallId) ?? null : null
    if (known !== null) return { pos: known }
    const bracket = bracketOf(committedAt)
    return bracket.pos === null ? { pos: null, ...(bracket.note ? { note: bracket.note } : {}) } : { pos: bracket.pos, note: bracket.note ?? undefined }
  }

  /**
   * 还原一条 Write/Edit 记录（合并链上的一步）。
   * 漂移校验只比这一步自己的后镜像：当前内容必须仍是「该记录认定的还原后状态」，否则跳过该文件并上报。
   */
  const restoreWriteRecord = (record: FileSnapshotRecord, assumeInWindow = false): WriteStepOutcome => {
    const absolute = resolve(record.filePath)
    const shown = displayPath(absolute, input.cwd)
    try {
      const fileExists = existsSync(absolute)
      // 后镜像缺失时只能退化为「文件还在就说明被改过」；有后镜像就逐字节比对。
      // assumeInWindow：链上更晚那一步已确认磁盘仍停在窗口内的已知状态，更早那步不再单独比后镜像。
      if (!assumeInWindow) {
        const postPath = blobPath(input.sessionId, record.postBlob)
        const drifted = postPath ? !fileExists || !contentMatchesBlob(absolute, postPath) : fileExists
        if (drifted) return { status: 'skipped', shown, reason: '该次写入之后文件又被修改过' }
      }

      const contentBefore = fileExists ? readFileSync(absolute) : null
      if (record.existed) {
        const preContent = readBlob(input.sessionId, record.preBlob)
        if (!preContent) return { status: 'skipped', shown, reason: '写入前的快照内容已缺失' }
        const parent = dirname(absolute)
        if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
        writeFileSync(absolute, preContent)
        return { status: 'restored', shown, absolute, before: contentBefore, after: preContent }
      }
      if (fileExists) {
        rmSyncWithRetry(absolute, { force: true })
        return { status: 'restored', shown, absolute, before: contentBefore, after: null }
      }
      return { status: 'noop', shown }
    } catch (error) {
      return { status: 'skipped', shown, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  // 命令快照候选先收齐：记录级问题（未快照 / 超预算 / HEAD 移动）当场照实上报，
  // 同一文件的命令快照候选先收齐：记录级问题（未快照 / 子树部分快照 / HEAD 移动）当场照实上报。
  const shellCandidates = collectShellRestoreCandidates({
    records: shellRecords,
    cwd: input.cwd,
    note: skip,
  })

  /** 合并链里逆向历史 Edit 用的 Pi patch 读取器（与整文件重放同一口径）。 */
  const replayPatches = createPiPatchReader(input.sessionId)

  /** 合并链上的一步：Write/Edit 记录、命令快照候选，或丢弃消息里的历史 Edit / 历史 Write 事件。 */
  type ChainStep =
    | { pos: number | null; seq: number; kind: 'write'; record: FileSnapshotRecord; posNote?: string }
    | { pos: number | null; seq: number; kind: 'shell'; candidate: ShellRestoreCandidate; posNote?: string }
    | { pos: number | null; seq: number; kind: 'replayEdit'; call: HistoricalWriteCall; posNote?: string }
    | { pos: number | null; seq: number; kind: 'replayWrite'; call: HistoricalWriteCall; posNote?: string }

  /**
   * 按位置升序（最早在前）排。
   * 位置取不到的记录（清单里的 tool id 在那条 tool_call 出现序号轴上找不到）退化成按 manifest seq 合并，
   * 并整体排在最早一侧：这样它仍然参与合并链（按记录顺序往前接），不会把文件停在中间态；
   * 是否覆回仍由各自那一步的前镜像与漂移判断把关。
   */
  const ascendingSteps = (steps: ChainStep[]): ChainStep[] => [...steps].sort((a, b) => {
    const ap = a.pos ?? Number.MIN_SAFE_INTEGER
    const bp = b.pos ?? Number.MIN_SAFE_INTEGER
    return ap !== bp ? ap - bp : a.seq - b.seq
  })

  const writeRecordsByFile = new Map<string, FileSnapshotRecord[]>()
  for (const record of targets) {
    const key = compareKey(resolve(record.filePath))
    const list = writeRecordsByFile.get(key)
    if (list) list.push(record)
    else writeRecordsByFile.set(key, [record])
  }

  // 历史 Edit 事件：只取完全没有 manifest 记录的文件（有记录的一律以快照为准），按 tool id 落到位置轴上。
  const replayEventsByFile = new Map<string, ChainStep[]>()
  const replayFiles: HistoricalWriteCall[][] = []
  if (input.droppedMessages && input.droppedMessages.length > 0) {
    const grouped = new Map<string, HistoricalWriteCall[]>()
    for (const call of collectHistoricalWriteCalls(input.droppedMessages, input.cwd)) {
      const key = compareKey(call.absolute)
      if (coveredPaths.has(key) || hasSkippedPathSegment(call.absolute)) continue
      const list = grouped.get(key)
      if (list) list.push(call)
      else grouped.set(key, [call])
    }
    for (const [key, calls] of grouped) {
      replayFiles.push(calls)
      const shellSteps = shellCandidates.get(key) ?? []
      if (shellSteps.length === 0) continue
      replayEventsByFile.set(key, calls.map((call) => ({
        pos: positionOf(call.toolCallId),
        seq: 0,
        kind: call.kind === 'edit' ? 'replayEdit' as const : 'replayWrite' as const,
        call,
      })))
    }
  }

  /** pending/ 超总量上限被丢掉的前镜像，合并链与命令快照阶段一起汇总成一条说明。 */
  const prunedPendingRels: string[] = []

  /** 合并链上某一步对应文件的绝对路径（不同来源的记录存的口径不一样）。 */
  const absoluteOfChainStep = async (step: ChainStep | undefined): Promise<string | null> => {
    if (!step) return null
    if (step.kind === 'write') return resolve(step.record.filePath)
    if (step.kind === 'shell') return resolve(step.candidate.record.gitRoot ?? '', step.candidate.file.path)
    return step.call.absolute
  }

  /** 合并链上某一步认定的前镜像内容；取不到（历史事件只能逆向重放）返回 null。 */
  const preImageContentOf = async (step: ChainStep): Promise<Buffer | null> => {
    if (step.kind === 'write') return step.record.existed ? readBlob(input.sessionId, step.record.preBlob) : null
    if (step.kind === 'shell') return readShellPreImageContent(input.sessionId, step.candidate.record, step.candidate.file)
    return null
  }

  /**
   * 保守不覆回（settings.agentRewindRestoreDirty=false）时，链上更早几步可达的前镜像也另存进 pending/，
   * 让「文件停在已知状态」这件事带上可取回路径，而不是只留一句模糊原因。
   */
  const stashOlderPreImages = async (older: ChainStep[], absolute: string): Promise<string | null> => {
    let earliest: string | null = null
    for (const step of older) {
      const content = await preImageContentOf(step)
      if (!content) continue
      const saved = stashPendingPreImage(input.sessionId, { rel: basename(absolute), absolute, content })
      for (const dropped of saved.dropped) prunedPendingRels.push(dropped.rel)
      if (!earliest && saved.savedPath) earliest = saved.savedPath
    }
    return earliest
  }

  /**
   * 按位置降序推进一条合并链：每步只跟自己记录的后镜像比漂移，落盘一步才往前一步，
   * 落点就是链上位置最早那份前镜像。任何一步还原不了就停在该步并把原因报清楚（不再往前硬接）。
   */
  const runRestoreChain = async (
    steps: ChainStep[],
    journalNow: RestoreJournalRecord[],
  ): Promise<{ changed: boolean; shown: string; suffixes: string[] }> => {
    const ascending = ascendingSteps(steps)
    const shownOf = (absolute: string): string => displayPath(absolute, input.cwd)
    let shown = ''
    const suffixes: string[] = []
    let changed = false
    // 只有「一部分记录能落到位置轴、另一部分不能」才需要报位置未知：全都不能落轴时整条链统一按 seq 合并，没有混排歧义。
    // 只要链上有记录找不到 tool_call 位置就报位置未知（哪怕已用 committedAt 夹逼出一个区间），
    // 全都找不到时整条链统一按 seq 合并，没有混排歧义，仍然不用报。
    const unknownPosition
      = (ascending.some((step) => step.posNote !== undefined) || ascending.some((step) => step.pos === null))
        && ascending.some((step) => step.posNote === undefined && step.pos !== null)
    // 链上更晚那一步的漂移校验已通过（含「保守不覆回」那一步），说明磁盘仍停在窗口内的已知状态；
    // 之后更早的几步因此不必再各自比后镜像，直接按位置往前取前镜像。
    let assumeInWindow = false
    /**
     * 链认定的「当前这一步开始时的文件内容」（null = 直接用磁盘，尚未出现磁盘与链不一致的情况）。
     * 保守不覆回时磁盘停在命令后状态，而链已经认为文件该是那份前镜像了，历史 Edit 的逆替换必须以链为准。
     */
    let chainContent: Buffer | null = null
    /** 链停在了第几步（0 = 已经回到窗口内最早那份前镜像）。 */
    let stoppedAt = 0
    for (let index = ascending.length - 1; index >= 0; index -= 1) {
      const step = ascending[index]
      if (!step) continue
      stoppedAt = index
      if (step.kind === 'write') {
        const outcome = restoreWriteRecord(step.record, assumeInWindow)
        shown = outcome.shown
        if (outcome.status === 'skipped') {
          skip(outcome.shown, outcome.reason)
          break
        }
        changed = true
        assumeInWindow = true
        if (outcome.status === 'restored') {
          chainContent = outcome.after ? Buffer.from(outcome.after) : null
          appendRestoreJournal(input.sessionId, outcome.absolute, outcome.before, outcome.after, journalNow)
        }
        continue
      }
      if (step.kind === 'shell') {
        const outcome = await restoreShellFileCandidate({
          sessionId: input.sessionId,
          candidate: step.candidate,
          cwd: input.cwd,
          ...(assumeInWindow ? { assumeInWindow: true } : {}),
        })
        for (const rel of outcome.droppedPendingRels) prunedPendingRels.push(rel)
        shown = outcome.shown
        if (outcome.status === 'restored') {
          changed = true
          assumeInWindow = true
          chainContent = outcome.after ? Buffer.from(outcome.after) : null
          for (const suffix of outcome.suffixes) if (!suffixes.includes(suffix)) suffixes.push(suffix)
          appendRestoreJournal(input.sessionId, outcome.absolute, outcome.before ?? null, outcome.after ?? null, journalNow)
          continue
        }
        const reason = outcome.reason ?? '命令快照无法还原该文件'
        if (outcome.deferredPreImage) {
          // 保守不覆回：那份前镜像已由命令快照阶段另存到 pending/；链继续往前取更早的可达前镜像。
          skip(outcome.shown, reason)
          if (outcome.deferredPendingPath) appendSkip(outcome.shown, `这一步的前镜像可从这里取回：${outcome.deferredPendingPath}`)
          assumeInWindow = true
          chainContent = Buffer.from(outcome.deferredPreImage)
          continue
        }
        skip(outcome.shown, reason)
        // 只有「磁盘已不在窗口内已知状态」（漂移）才让链停住；这一步单纯没有前镜像（未快照 / 无前镜像）不挡更早那几步。
        if (outcome.drifted) break
        continue
      }
      const absolute = step.call.absolute
      shown = shownOf(absolute)
      if (step.kind === 'replayWrite') {
        // 该 Write 之前对同一路径的 read 明确失败于「文件不存在」= 可证明新建，回退时删除该文件。
        if (step.call.provenNew === true) {
          if (existsSync(absolute)) {
            const before = readFileSync(absolute)
            rmSyncWithRetry(absolute, { force: true })
            appendRestoreJournal(input.sessionId, absolute, before, null, journalNow)
            if (!suffixes.includes(SUFFIX_HISTORICAL_WRITE_PROVEN_NEW)) suffixes.push(SUFFIX_HISTORICAL_WRITE_PROVEN_NEW)
            changed = true
          }
          break
        }
        // 历史 Write 覆盖前的内容压根没记录，只能报原因；更早那几步也不再往前硬接。
        skip(shown, REASON_HISTORICAL_WRITE_UNRECOVERABLE)
        break
      }
      if (chainContent === null && !existsSync(absolute)) {
        skip(shown, '文件已不存在，无法逆向重放')
        break
      }
      const before = chainContent ?? readFileSync(absolute)
      const outcome = revertOneHistoricalCall({
        absolute,
        call: step.call,
        patches: replayPatches,
        ...(chainContent === null ? {} : { content: chainContent }),
      })
      if (!outcome.ok) {
        skip(shown, outcome.reason)
        break
      }
      writeFileSync(absolute, outcome.content, 'utf-8')
      chainContent = Buffer.from(outcome.content, 'utf-8')
      changed = true
      assumeInWindow = true
      if (!suffixes.includes(REPLAY_SUFFIX)) suffixes.push(REPLAY_SUFFIX)
      appendRestoreJournal(input.sessionId, absolute, before, Buffer.from(outcome.content, 'utf-8'), journalNow)
    }
    // 链停在中间步（后面还有更早的前镜像没取到）：把可达的那几份也另存进 pending/，原因里给出可取回路径。
    if (stoppedAt > 0 && shown) {
      const older = ascending.slice(0, stoppedAt)
      const absolute = await absoluteOfChainStep(ascending[stoppedAt])
      if (absolute) {
        const path = await stashOlderPreImages(older, absolute)
        if (path) appendSkip(shown, `${NOTE_CHAIN_STOPPED}${path}`)
      }
    }
    if (unknownPosition && shown) {
      appendSkip(shown, NOTE_UNKNOWN_POSITION)
      // 夹逼出区间的记录，把区间一起写进说明，便于事后核对它到底被排到了哪一段。
      for (const step of ascending) {
        if (step.posNote && shown) appendSkip(shown, step.posNote)
      }
    }
    return { changed, shown, suffixes }
  }

  // 合并链只接管「同一文件同时有两类以上事件」的那些；单一来源的文件仍走各自口径（命令快照去噪、整文件原子重放）。
  const chainKeys = new Set<string>()
  for (const [key, replaySteps] of replayEventsByFile) {
    if (replaySteps.length > 0 && shellCandidates.has(key)) chainKeys.add(key)
  }
  for (const key of writeRecordsByFile.keys()) {
    if (shellCandidates.has(key) || replayEventsByFile.has(key)) chainKeys.add(key)
  }
  for (const key of shellCandidates.keys()) {
    if (writeRecordsByFile.has(key) || replayEventsByFile.has(key)) chainKeys.add(key)
  }

  for (const key of chainKeys) {
    const steps: ChainStep[] = [
      ...(writeRecordsByFile.get(key) ?? []).map((record) => {
        const at = posOrBracket(record.toolCallId, record.committedAt)
        return { pos: at.pos, ...(at.note ? { posNote: at.note } : {}), seq: record.seq, kind: 'write' as const, record }
      }),
      ...(shellCandidates.get(key) ?? []).map((candidate) => {
        const at = posOrBracket(candidate.record.toolCallId, candidate.record.committedAt)
        return { pos: at.pos, ...(at.note ? { posNote: at.note } : {}), seq: candidate.record.seq, kind: 'shell' as const, candidate }
      }),
      ...(replayEventsByFile.get(key) ?? []),
    ]
    const merged = await runRestoreChain(steps, journal)
    if (merged.changed && merged.shown) pushChanged(`${merged.shown}${merged.suffixes.join('')}`)
  }

  // 链没接手的单来源文件：只有 Write/Edit 记录的按快照逐条还原，命令快照交给后面的 restoreShellSnapshots。
  for (const record of targets) {
    if (chainKeys.has(compareKey(resolve(record.filePath)))) continue
    const outcome = restoreWriteRecord(record)
    if (outcome.status === 'skipped') {
      skip(outcome.shown, outcome.reason)
      continue
    }
    if (outcome.status === 'restored') {
      appendRestoreJournal(input.sessionId, outcome.absolute, outcome.before, outcome.after, journal)
    }
    pushChanged(outcome.shown)
  }

  // 写记录不再物理删除，改成打「已被这次回退消费」的标记：同一窗口再次回退时按同一切点重放这次还原，
  // 撤销回退（replayRestoreJournal / clearRestoreJournal）时清掉标记，于是可以再来一次。
  if (targets.length > 0) {
    const consumedSeqs = new Set(targets.map((record) => record.seq))
    state.records = state.records.map((record) => (
      consumedSeqs.has(record.seq) && !isShellSnapshotRecord(record)
        ? { ...record, consumedByRewind: rewindUndoId ?? cut, consumedByCut: cut }
        : record
    ))
    persistManifest(input.sessionId, state)
  }
  // 先落恢复日志，再清孤儿 blob，否则日志刚写的前镜像会被当成孤儿删掉。
  persistRestoreJournal(input.sessionId, journal, rewindUndoId)
  removeOrphanBlobs(input.sessionId, state)

  // 只有历史 Edit 事件、既没快照也没命令快照的文件：仍按「整文件算完再一次写盘」的原子口径重放。
  // 已经进合并链的那些文件用 coveredPaths 挡在重放之外，避免同一步被还原两次。
  const pathsExcludedFromReplay = new Set(coveredPaths)
  for (const key of chainKeys) pathsExcludedFromReplay.add(key)
  const replayHandledPaths = new Map<string, string>()
  if (replayFiles.length > 0) {
    const replayed = await replayHistoricalEdits({
      sessionId: input.sessionId,
      droppedMessages: input.droppedMessages ?? [],
      coveredPaths: pathsExcludedFromReplay,
      cwd: input.cwd,
    })
    for (const changed of replayed.filesChanged) pushChanged(changed)
    for (const item of replayed.skipped) skip(item.filePath, item.reason)
    removeOrphanBlobs(input.sessionId, state)
    for (const calls of replayFiles) {
      const first = calls[0]
      if (!first) continue
      const key = compareKey(first.absolute)
      if (pathsExcludedFromReplay.has(key) || replayHandledPaths.has(key)) continue
      replayHandledPaths.set(key, displayPath(first.absolute, input.cwd))
    }
  }

  // 剩下的才是纯命令快照覆盖的文件：同一文件若已被 Write/Edit 快照、合并链或历史 Edit 重放处理过就不再重复动它。
  const handledByEarlierStages = new Set<string>()
  for (const record of targets) handledByEarlierStages.add(compareKey(resolve(record.filePath)))
  for (const key of chainKeys) handledByEarlierStages.add(key)
  for (const key of replayHandledPaths.keys()) handledByEarlierStages.add(key)

  const shellRestored = await restoreShellSnapshots({
    sessionId: input.sessionId,
    records: shellRecords,
    handledPaths: handledByEarlierStages,
    cwd: input.cwd,
  })
  if (shellRestored.restored.length > 0) {
    const journalNow = loadRestoreJournal(input.sessionId)
    for (const item of shellRestored.restored) {
      appendRestoreJournal(input.sessionId, item.absolute, item.before, item.after, journalNow)
    }
    persistRestoreJournal(input.sessionId, journalNow, rewindUndoId)
  }
  if (shellRecords.length > 0) {
    // 命令快照记录同样只打标记不删除，理由与上面写记录一致。
    const consumedShellSeqs = new Set(shellRecords.map((record) => record.seq))
    state.records = state.records.map((record) => (
      consumedShellSeqs.has(record.seq) && isShellSnapshotRecord(record)
        ? { ...record, consumedByRewind: rewindUndoId ?? cut, consumedByCut: cut }
        : record
    ))
    persistManifest(input.sessionId, state)
  }
  for (const changed of shellRestored.filesChanged) pushChanged(changed)
  for (const item of shellRestored.skipped) skip(item.filePath, item.reason)
  if (prunedPendingRels.length > 0) {
    const item = pendingPrunedSkipItem(input.sessionId, prunedPendingRels)
    skip(item.filePath, item.reason)
  }
  // L8 之后消费不再物理删除记录，这里补上回收时机：本次回退消费的是切点 cut，
  // 仍标着别个切点的已消费记录（更早那次回退留下的、不在本次窗口里的）已经没有任何入口会再用到，
  // 连同只被它们引用的 blob 一起回收。本次窗口刚打标记的记录 consumedByCut === cut，动不到它们。
  // 真有记录被清时 pruneConsumedSnapshotRecords 内部已用最新 manifest 跑过 removeOrphanBlobs，
  // 不能再拿这里的旧 state 跑一遍，否则会把刚释放的 blob 又当成仍被引用而留下。
  if (pruneConsumedSnapshotRecords(input.sessionId, { keepCut: cut }).removedRecords === 0) {
    removeOrphanBlobs(input.sessionId, state)
  }

  return {
    filesChanged,
    skipped: [...skipped].map(([filePath, reason]) => ({ filePath, reason })),
  }
}
