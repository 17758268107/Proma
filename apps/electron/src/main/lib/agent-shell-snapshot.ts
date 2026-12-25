/**
 * Bash / PowerShell 造成的文件改动的快照（回退时反向还原）
 *
 * 命令工具不像 Write/Edit 那样能拿到单个文件的前镜像，这里分两种模式：
 *
 * 1) git 仓库内：只取「命令工作目录子树」的只读视图，成本随子树而不是整仓增长。
 *    命令前记 `preHead` 与 `git status --porcelain=v1 -z -- <子树前缀>`，命令后再取一次
 *    status 与 postHead，两次差异推出「这条命令碰过的文件」；某文件命令前是否已跟踪，
 *    逐文件用 `git cat-file -e <preHead>:<repo 相对路径>` 判定（不依赖任何整仓清单缓存），
 *    已跟踪的用 `git show <preHead>:<repo 相对路径>` 现取内容（零拷贝），命令前就已脏/未跟踪
 *    的才把内容存进既有 blobs/ 内容寻址目录。
 *    子树跟踪文件数 / 改动条目数超出预算时不再「全有或全无」，降级成 3) 的 mtime 窗口模式。
 * 3) mtime 窗口模式（git 子树超预算时的降级路径，完全不依赖 status / ls-files）：
 *    命令前只记 `{gitRoot, prefix, preHead, windowStartMs}`，不做任何整仓枚举；命令后做一次
 *    有预算的递归遍历（时间 / 命中数 / 扫描条目数三道闸，任一超出立刻停），只取 mtime 落在窗口内的
 *    候选，再用 `cat-file -e <preHead>:<rel>` + `git show` 与当前文件做行尾归一比较去噪——
 *    内容相等就说明这条命令没动它，直接丢弃这个 mtime 假阳。扫描超预算时不整体放弃：
 *    预算内已确认的改动照常还原，另外记一条「命令目录过大，仅覆盖预算内发现的改动」。
 * 4) 非 git 目录：对命令 cwd 子树做「有预算的内容快照」——文件数 / 累计字节 / 单文件字节 /
 *    墙上时间四道闸，任一超出就立刻停止遍历并如实记「未快照」；预算内才记前后状态，
 *    回退时前镜像覆回、命令新建的删除、命令删除的写回前镜像。
 *
 * git 三种模式下被命令删掉的文件一律按前镜像 blob / `<preHead>:<rel>` 重建（与 dir 模式对齐）。
 * 命令前就已是改动状态的文件默认不自动覆回（覆回会连带丢弃你的手工改动判断），只把前镜像另存到
 * `<snapshots>/<sessionId>/pending/` 并在未恢复提示里给出可手动取回的路径；
 * 设置 `agentRewindRestoreDirty: true` 才恢复自动覆回。
 *
 * 所有阈值判定都是「边算边停」：ls-files 流式计数一到上限就 kill 进程，status 解析到条目
 * 超上限就立即收手，非 git 子树遍历带墙上时间熔断；不存在整树/整仓的无界扫描。
 *
 * 只允许这些只读子命令：rev-parse / ls-files / status --porcelain=v1 -z / show / cat-file -e /
 * hash-object / config --get。任何写子命令（checkout/restore/stash/reset/add/commit/clean/apply/
 * switch/merge/rebase/gc）一律不调用。每个 git 调用都带超时；超时或失败一律降级为「未快照」，
 * 绝不抛错影响工具执行。
 */

import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { FileSnapshotRecord, FileSnapshotState } from './agent-file-snapshot'
import type { AppSettings } from '../../types/settings'
import { normalizeAgentShellSnapshotBudget } from '../../types/settings'
import { rmSyncWithRetry } from './fs-retry'
import { getSettings } from './settings-service'
import { resolveAgentFileSnapshotsDir } from './config-paths'
import {
  MAX_SNAPSHOT_BYTES,
  compareKey,
  displayPath,
  hasSkippedPathSegment,
  loadSnapshotState,
  persistManifest,
  readBlob,
  removeOrphanBlobs,
  writeBlob,
} from './agent-file-snapshot'

/** manifest 中标识命令快照记录的工具名（与 write/edit 共用同一份 manifest）。 */
export const SHELL_SNAPSHOT_TOOL_NAME = 'shell'
/** head 版本还原的文件在 filesChanged 里的来源标注。 */
const HEAD_RESTORE_SUFFIX = '（由 git HEAD 还原）'
/** 覆回时按当前文件主行尾做过 LF/CRLF 转换的标注。 */
const EOL_CONVERTED_SUFFIX = '（按当前行尾还原）'
/** 归一化比较后判定「只差行尾」时的 skipped 原因。 */
const REASON_EOL_ONLY_DIFF = '内容与 HEAD 归一化后一致（仅行尾差异），未覆写'
/** 被命令删掉的文件在回退时重建出来的标注。 */
const DELETED_REBUILT_SUFFIX = '（命令删除的文件已重建）'
/** 按命令前快照覆回「命令前已脏」文件时的标注。 */
const DIRTY_RESTORED_SUFFIX = '（含回退前的手工改动）'
/** 读不到行尾策略时的说明后缀。 */
const EOL_FALLBACK_NOTE = '（读不到 core.autocrlf/.gitattributes，按 LF 还原）'

/** `git status` 允许的等待上限；其它只读命令更短。 */
let GIT_STATUS_TIMEOUT_MS = 8_000
let GIT_DEFAULT_TIMEOUT_MS = 3_000
/** 命令子树内跟踪文件数超过该数量就放弃快照（project 模式共享工作区实测 35 万文件）。 */
let MAX_TRACKED_FILES = 20_000
/** status 条目数超过该数量就放弃快照。 */
let MAX_STATUS_ENTRIES = 2_000
/** 单条命令记录最多为多少个「命令前已脏」的文件存内容 blob。 */
let MAX_PRE_BLOB_FILES = 2_000
/** 单条命令记录最多还原多少个被碰过的文件。 */
let MAX_TOUCHED_FILES = 2_000
/** 单会话保留的命令快照记录数上限，超过后按最旧 seq 丢弃并清孤儿 blob。 */
let MAX_SHELL_RECORDS = 200
/** 跟踪文件计数的进程内缓存有效期，避免每条命令都数一遍。 */
let TRACKED_LIST_TTL_MS = 10 * 60 * 1000
/** 非 git 目录子树快照：文件数上限。 */
let MAX_DIR_FILES = 2_000
/** 非 git 目录子树快照：累计字节上限。 */
let MAX_DIR_BYTES = 64 * 1024 * 1024
/** 非 git 目录子树遍历的墙上时间上限。 */
let DIR_SCAN_TIMEOUT_MS = 2_000
/** mtime 窗口模式：命令前记窗口起点时预留的时钟误差（毫秒），避免文件系统与进程时钟的小偏差漏掉候选。 */
let MTIME_CLOCK_SKEW_MS = 2_000
/** mtime 窗口模式：命令后遍历的墙上时间上限。 */
let MTIME_SCAN_TIMEOUT_MS = 4_000
/** mtime 窗口模式：候选命中数上限。 */
let MTIME_MAX_HITS = 2_000
/** mtime 窗口模式：扫描条目数上限（35 万文件的仓库靠它 + 时间闸兜住）。 */
let MTIME_MAX_ENTRIES = 200_000
/** 脏文件前镜像副本目录 pending/ 的总量上限，超过后从最旧开始丢弃。 */
let MAX_PENDING_BYTES = 512 * 1024 * 1024
/**
 * headMoved（命令自己动过 HEAD）时，用 ls-files 补查改动集的候选上限。
 * 每个候选要再跑 cat-file + show 两个只读子命令，因此这个上限同时也是子进程数的上限，宁小勿大。
 */
let MAX_HEAD_MOVED_CANDIDATES = 200
/** 非 git 目录续扫账本里累计保留的前镜像条目上限，超过就停在部分快照不再无限涨。 */
let MAX_DIR_RESUME_ENTRIES = 20_000
/** 一次 hash-object 批量取内容 hash 的路径数。 */
const HASH_CHUNK_SIZE = 100
/** git 子进程的统一输出上限；status 超出即视为改动条目超预算。 */
const GIT_MAX_BUFFER = 64 * 1024 * 1024

/** 仅测试使用：把预算或超时压到极小，以覆盖「未快照」的各条降级分支。 */
export function setShellSnapshotLimitsForTest(limits: {
  gitTimeoutMs?: number
  statusTimeoutMs?: number
  maxTrackedFiles?: number
  maxStatusEntries?: number
  maxPreBlobFiles?: number
  maxTouchedFiles?: number
  maxRecords?: number
  maxDirFiles?: number
  maxDirBytes?: number
  dirScanTimeoutMs?: number
  mtimeClockSkewMs?: number
  mtimeScanTimeoutMs?: number
  mtimeMaxHits?: number
  mtimeMaxEntries?: number
  maxHeadMovedCandidates?: number
  maxPendingBytes?: number
}): void {
  if (limits.gitTimeoutMs !== undefined) GIT_DEFAULT_TIMEOUT_MS = limits.gitTimeoutMs
  if (limits.statusTimeoutMs !== undefined) GIT_STATUS_TIMEOUT_MS = limits.statusTimeoutMs
  if (limits.maxTrackedFiles !== undefined) { MAX_TRACKED_FILES = limits.maxTrackedFiles; pinnedBudgetKeys.add('maxTrackedFiles') }
  if (limits.maxStatusEntries !== undefined) { MAX_STATUS_ENTRIES = limits.maxStatusEntries; pinnedBudgetKeys.add('maxStatusEntries') }
  if (limits.maxPreBlobFiles !== undefined) MAX_PRE_BLOB_FILES = limits.maxPreBlobFiles
  if (limits.maxTouchedFiles !== undefined) MAX_TOUCHED_FILES = limits.maxTouchedFiles
  if (limits.maxRecords !== undefined) MAX_SHELL_RECORDS = limits.maxRecords
  if (limits.maxDirFiles !== undefined) { MAX_DIR_FILES = limits.maxDirFiles; pinnedBudgetKeys.add('maxDirFiles') }
  if (limits.maxDirBytes !== undefined) { MAX_DIR_BYTES = limits.maxDirBytes; pinnedBudgetKeys.add('maxDirBytes') }
  if (limits.dirScanTimeoutMs !== undefined) { DIR_SCAN_TIMEOUT_MS = limits.dirScanTimeoutMs; pinnedBudgetKeys.add('dirScanTimeoutMs') }
  if (limits.mtimeClockSkewMs !== undefined) MTIME_CLOCK_SKEW_MS = limits.mtimeClockSkewMs
  if (limits.mtimeScanTimeoutMs !== undefined) { MTIME_SCAN_TIMEOUT_MS = limits.mtimeScanTimeoutMs; pinnedBudgetKeys.add('mtimeScanTimeoutMs') }
  if (limits.mtimeMaxHits !== undefined) MTIME_MAX_HITS = limits.mtimeMaxHits
  if (limits.mtimeMaxEntries !== undefined) MTIME_MAX_ENTRIES = limits.mtimeMaxEntries
  if (limits.maxPendingBytes !== undefined) MAX_PENDING_BYTES = limits.maxPendingBytes
  if (limits.maxHeadMovedCandidates !== undefined) MAX_HEAD_MOVED_CANDIDATES = limits.maxHeadMovedCandidates
}

/**
 * 被 `setShellSnapshotLimitsForTest` 显式钉住的预算项。
 * settings.agentShellSnapshotBudget 只覆盖没被钉住的项，否则老用例里压到极小的预算会被设置默认值冲掉。
 */
const pinnedBudgetKeys = new Set<keyof NonNullable<AppSettings['agentShellSnapshotBudget']>>()

/** 解除测试对预算项的钉住，让 settings.agentShellSnapshotBudget 重新生效（仅测试使用）。 */
export function clearShellSnapshotBudgetPinsForTest(): void {
  pinnedBudgetKeys.clear()
}

/** 把 settings.agentShellSnapshotBudget 应用到进程内预算变量（被测试钉住的项不动）。 */
function applySnapshotBudgetFromSettings(): void {
  const budget = normalizeAgentShellSnapshotBudget(getSettings().agentShellSnapshotBudget)
  if (!pinnedBudgetKeys.has('maxTrackedFiles')) MAX_TRACKED_FILES = budget.maxTrackedFiles
  if (!pinnedBudgetKeys.has('maxStatusEntries')) MAX_STATUS_ENTRIES = budget.maxStatusEntries
  if (!pinnedBudgetKeys.has('maxDirFiles')) MAX_DIR_FILES = budget.maxDirFiles
  if (!pinnedBudgetKeys.has('maxDirBytes')) MAX_DIR_BYTES = budget.maxDirBytes
  if (!pinnedBudgetKeys.has('dirScanTimeoutMs')) DIR_SCAN_TIMEOUT_MS = budget.dirScanTimeoutMs
  if (!pinnedBudgetKeys.has('mtimeScanTimeoutMs')) MTIME_SCAN_TIMEOUT_MS = budget.mtimeScanTimeoutMs
}

/** `rev-parse` 报这句才说明「这里不是 git 仓库」，可以改走子树内容快照。 */
const GIT_NOT_A_REPO = /not a git repository/i
const REASON_GIT_TIMEOUT = 'git 命令超时，命令前的文件状态未快照'
const REASON_GIT_FAILED = 'git 命令失败，命令前的文件状态未快照'
const REASON_TRACKED_OVER_BUDGET = '命令子树的跟踪文件数超过快照预算，命令前的文件状态未快照'
const REASON_STATUS_OVER_BUDGET = '命令子树的改动条目数超过快照预算，命令前的文件状态未快照'
const REASON_POST_STATUS_FAILED = '命令执行后的 git 状态未取得，无法确定这条命令碰过哪些文件'
const REASON_TOUCHED_OVERFLOW = '这条命令改动的文件超过还原预算，未逐文件还原'
const REASON_ABORTED = '命令被中止，未采集命令后的文件状态'
const REASON_DIRTY_WITHOUT_BLOB = '命令执行前该文件已是改动状态，内容未快照'
/** 非 git 目录部分快照里「命令后扫到、前镜像没扫到」的文件：不能判新建，只能报未知前镜像。 */
const REASON_DIR_PARTIAL_NEW = '非 git 目录子树超预算，只快照了预算内已扫部分，无法确认该文件的命令前内容'
/** mtime 降级模式里 preHead 没有该路径（未跟踪）：命令前是否已存在根本无从判定。 */
const REASON_MTIME_UNTRACKED = 'mtime 降级模式未做命令前扫描，该未跟踪文件的命令前内容未记录'
const REASON_CAT_FILE_FAILED = '无法确认该文件在命令前是否已被 git 跟踪'
/** mtime 窗口模式扫描超预算时的说明（路径位填扫描根目录）。 */
const mtimeOverBudgetReason = (scanned: number): string =>
  `命令目录过大，仅覆盖预算内发现的改动，已扫描 ${scanned} 项`
/** 严格模式（settings.agentShellStrictSnapshot）那次命令前扫描本身超预算时的说明（路径位填扫描根目录）。 */
const strictScanOverBudgetReason = (scanned: number): string =>
  `严格模式扫描未跟踪文件超预算（已扫 ${scanned} 项），未记录它们的命令前内容`
/** 非 git 目录部分快照（预算内已扫部分）的说明（路径位填扫描根目录）。 */
const dirPartialSnapshotNote = (scanned: number, gate: string, coverage?: string): string =>
  `非 git 目录子树过大，仅快照预算内已扫描部分（${scanned} 项，停在${gate}闸），未覆盖全部改动${coverage ? `；${coverage}` : ''}`
/** headMoved（命令动过 HEAD）时 ls-files 候选超预算的说明（路径位填扫描根目录）。 */
const REASON_HEAD_MOVED_CANDIDATES_OVER = (limit: number): string =>
  `这条命令改动了 HEAD，按跟踪文件补查改动集时候选超出上限（只覆盖前 ${limit} 个），可能仍有未还原的改动`
/** 命令前已脏、默认保守跳过覆回时的说明（后面接可手动取回的 pending 路径）。 */
const REASON_DIRTY_DEFERRED = '命令前该文件已是改动状态，覆回会连带丢弃你的手工改动，已另存前镜像：'
const REASON_PENDING_WRITE_FAILED = '命令前该文件已是改动状态，覆回会连带丢弃你的手工改动，但前镜像副本写入失败'
/** pending/ 超总量上限丢弃最旧副本时的说明。 */
const REASON_PENDING_PRUNED = '前镜像副本超过快照总量上限，已丢弃最旧副本'
/** mtime 模式没有可用 HEAD 时的说明（沿用未快照预算文案，避免让用户以为整仓被扫过）。 */
const REASON_MTIME_NO_HEAD = REASON_TRACKED_OVER_BUDGET

/** 路径 child 是否落在 parent 之内（含自身）；两边都按 compareKey 归一。 */
function isWithin(parent: string, child: string): boolean {
  const rel = relative(compareKey(parent), compareKey(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 命令快照目录前缀（settings.agentShellSnapshotRoots，只在 settings.json 手填）：
 * 留空 = 不限制，保持既有「命令 cwd 即快照根」的行为；非空时只有 cwd 落在某个前缀下才快照，
 * 命中多个前缀取最长的那个。返回 null 表示「配了前缀但 cwd 不在其中」，本次不做快照。
 */
function resolveSnapshotScopeRoot(cwd: string): { scopeRoot: string } | null {
  const roots = getSettings().agentShellSnapshotRoots ?? []
  if (roots.length === 0) return { scopeRoot: cwd }
  let best = ''
  for (const root of roots) {
    const absolute = resolve(root)
    if (!isWithin(absolute, cwd)) continue
    if (compareKey(absolute).length > compareKey(best).length) best = absolute
  }
  return best ? { scopeRoot: best } : null
}

/** 脏文件覆回开关（settings.agentRewindRestoreDirty），缺省 false = 保守不覆回。 */
function restoreDirtyEnabled(): boolean {
  return getSettings().agentRewindRestoreDirty === true
}

/** pending/ 里一条前镜像副本的索引记录。 */
export interface PendingPreImageRef {
  /** 快照根相对路径（正斜杠），用于生成 pending/ 下的文件名。 */
  rel: string
  /** 该文件当时的绝对路径，供 skipped 提示里定位。 */
  absolute: string
  /** 内容 blob 名，与 blobs/ 同名；纳入 referencedBlobs 免被孤儿清理扫掉。 */
  hash: string
  size: number
  at: number
}

function pendingDirOf(sessionId: string): string {
  return join(resolveAgentFileSnapshotsDir(sessionId), 'pending')
}

function pendingIndexPath(sessionId: string): string {
  return join(pendingDirOf(sessionId), 'index.jsonl')
}

/** 读 pending/ 索引；损坏行直接丢弃。 */
export function loadPendingPreImageRefs(sessionId: string): PendingPreImageRef[] {
  const file = pendingIndexPath(sessionId)
  if (!existsSync(file)) return []
  const refs: PendingPreImageRef[] = []
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as PendingPreImageRef
      if (typeof parsed.rel === 'string' && typeof parsed.hash === 'string' && typeof parsed.absolute === 'string') refs.push(parsed)
    } catch {
      // 损坏行直接丢弃
    }
  }
  return refs
}

function persistPendingPreImageRefs(sessionId: string, refs: PendingPreImageRef[]): void {
  const dir = pendingDirOf(sessionId)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const lines = refs.map((ref) => JSON.stringify(ref)).join('\n')
  writeFileSync(pendingIndexPath(sessionId), lines.length > 0 ? `${lines}\n` : '', 'utf-8')
}

/** 相对路径 → pending/ 下的可手读文件名：分隔符与非法字符换成下划线，再挂上内容 hash 前缀防覆盖。 */
function pendingFileNameOf(rel: string, hash: string): string {
  const escaped = rel
    .split('/')
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => segment.replace(/[<>:"|?*\\/\u0000-\u001F]/g, '_'))
    .join('__')
  return `${escaped || 'file'}-${hash.slice(0, 8)}`
}

/**
 * 把「命令前已是改动状态」的文件前镜像另存一份到 pending/，供用户手动取回。
 * 超 pending/ 总量上限时从最旧副本开始丢，被丢的副本一并返回给调用方记 skipped。
 */
function savePendingPreImage(
  sessionId: string,
  args: { rel: string; absolute: string; content: Buffer },
): { savedPath: string | null; dropped: PendingPreImageRef[] } {
  try {
    const hash = writeBlob(sessionId, args.content)
    const dir = pendingDirOf(sessionId)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const savedPath = join(dir, pendingFileNameOf(args.rel, hash))
    writeFileSync(savedPath, args.content)
    const refs = loadPendingPreImageRefs(sessionId).filter((ref) => ref.rel !== args.rel)
    refs.push({ rel: args.rel, absolute: args.absolute, hash, size: args.content.length, at: Date.now() })
    const dropped: PendingPreImageRef[] = []
    let total = refs.reduce((sum, ref) => sum + ref.size, 0)
    for (const ref of [...refs].sort((a, b) => a.at - b.at)) {
      if (total <= MAX_PENDING_BYTES) break
      try {
        rmSyncWithRetry(join(dir, pendingFileNameOf(ref.rel, ref.hash)), { force: true })
      } catch (error) {
        console.warn(`[命令快照] 清理 pending 副本失败 (${ref.rel}):`, error)
      }
      total -= ref.size
      dropped.push(ref)
    }
    persistPendingPreImageRefs(sessionId, refs.filter((ref) => !dropped.includes(ref)))
    return { savedPath, dropped }
  } catch (error) {
    console.warn(`[命令快照] 另存脏文件前镜像失败 (${args.rel}):`, error)
    return { savedPath: null, dropped: [] }
  }
}

/**
 * 用户在回退结果里点「取回」：把 pending/ 里那份「命令前已脏、保守没覆回」的前镜像写回原路径。
 *
 * 回退对这类文件一律不动磁盘（覆回会连带丢掉用户自己的手工改动），前镜像只是另存在 pending/。
 * 想要那份前镜像时走这里：按绝对路径找到 pending 索引项 → 取回内容写回原路径 →
 * 把该 pending 项连同副本一起消费掉（blob 交给 removeOrphanBlobs 回收）。
 */
export function restorePendingPreImage(sessionId: string, filePath: string): { restoredPath: string } {
  const refs = loadPendingPreImageRefs(sessionId)
  const key = compareKey(resolve(filePath))
  const matched = refs
    .filter((ref) => compareKey(resolve(ref.absolute)) === key)
    .sort((a, b) => b.at - a.at)
  if (matched.length === 0) throw new Error('这条路径没有待取回的前镜像副本')
  const ref = matched[0]!
  const savedPath = join(pendingDirOf(sessionId), pendingFileNameOf(ref.rel, ref.hash))
  const content = existsSync(savedPath) ? readFileSync(savedPath) : readBlob(sessionId, ref.hash)
  if (!content) throw new Error('待取回的前镜像副本已缺失')
  const absolute = resolve(ref.absolute)
  const parent = dirname(absolute)
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
  writeFileSync(absolute, content)
  try {
    rmSyncWithRetry(savedPath, { force: true })
  } catch (error) {
    console.warn(`[命令快照] 取回后清理 pending 副本失败 (${ref.rel}):`, error)
  }
  persistPendingPreImageRefs(sessionId, refs.filter((item) => item !== ref))
  removeOrphanBlobs(sessionId, loadSnapshotState(sessionId))
  return { restoredPath: absolute }
}

/** 非 git 子树快照里单个文件的边界状态。 */
export interface ShellSubtreeEntry {
  size: number
  mtimeMs: number
  /** 内容 sha1；前置扫描时同时作为 blob 名存进 blobs/。 */
  hash: string
}

/** 命令快照里单个被碰过文件的还原依据。 */
export interface ShellTouchedFile {
  /** git 模式：相对 gitRoot 的路径；非 git 子树模式：相对命令 cwd 的路径。都是正斜杠。 */
  path: string
  /**
   * pre-blob：命令前已脏/未跟踪且存了内容 blob（非 git 模式：命令前子树内存在该文件）；
   * head：命令前该文件的内容就是 preHead 版本（干净跟踪文件，或已删除的跟踪文件）；
   * new：命令前不存在（既不在 preHead 也不在改动集）；
   * missing：无法确定前镜像，只能记 skipped。
   */
  kind: 'pre-blob' | 'head' | 'new' | 'missing'
  blob?: string
  reason?: string
  /**
   * 前镜像的取得方式，供合并链判断这一步能不能和相邻步骤对上：
   * head = 取 `<preHead>:<path>` 的内容；blob = 命令前已存在、内容存进了 blobs/；unknown = 没有前镜像。
   * mtime 降级模式的跟踪文件也标 head，因此允许参与按位置排序的合并链。
   */
  preKind?: 'head' | 'blob' | 'unknown'
  /** 命令执行完该文件是否存在。 */
  postExists: boolean
  /**
   * 命令执行完该文件的内容 hash，供覆回前做漂移校验。
   * git 模式是 `hash-object --no-filters` 的 blob hash；非 git 模式是文件内容的 sha1。
   */
  postHash?: string
  /**
   * 严格模式（settings.agentShellStrictSnapshot）下 mtime 降级里判定为「命令前已是未跟踪文件」、
   * 且命令前内容已由那次完整扫描记进 blobs/ 的文件：它没有 HEAD 参照物，覆回不会丢 HEAD 版本，
   * 因此不走「脏文件保守不覆回」那条路，直接按命令前内容覆回。
   */
  strictUntracked?: boolean
}

export interface ShellPreStatusEntry {
  path: string
  indexStatus: string
  worktreeStatus: string
}

/** 判断一条 manifest 记录是否命令快照记录。 */
export function isShellSnapshotRecord(record: { toolName?: string }): boolean {
  return record.toolName === SHELL_SNAPSHOT_TOOL_NAME
}

export interface ShellSnapshotContext {
  sessionId: string
  toolCallId: string
  /** 命令实际生效的目录（已按 checkout 重定位规则算过）。 */
  cwd: string
}

interface GitOutcome {
  ok: boolean
  /** 文本视角的输出（UTF-8 解码），status / ls-files / rev-parse 用。 */
  stdout: string
  /** 原始字节，`show` 取 HEAD 版本时必须用它，避免二进制被 UTF-8 解码破坏。 */
  raw: Buffer
  reason: string
  /** 进程退出码；`cat-file -e` 用它区分「对象不存在」与真正的执行失败。 */
  code?: number
  /** 失败时的 stderr（LC_ALL=C，文案是英文），用于区分「路径不在该提交里」和仓库异常。 */
  stderr: string
  /** 输出超过 maxBuffer：该命令的规模本身已超出预算。 */
  overflow?: boolean
}

/** 取 execFile 错误里的 stderr；Bun 不填 stderr 字段，只有拼进 message 的原文，两种都认。 */
function readErrorStderr(error: { stderr?: string | Buffer; message?: string }): string {
  if (error.stderr) return typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf-8')
  return typeof error.message === 'string' ? error.message : ''
}

/** 起一个带超时的只读 git 进程；任何失败都以 reason 返回，不抛错。 */
function runGit(args: string[], cwd: string, timeoutMs: number): Promise<GitOutcome> {
  return new Promise((settled) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        encoding: 'buffer',
        // 只读视图：拒绝可选锁，git 因此不会写 index.lock / .git/index。
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', LC_ALL: 'C' },
      },
      (error, stdout) => {
        if (error) {
          const err = error as { killed?: boolean; signal?: string | number; code?: string | number; stderr?: string | Buffer; message?: string }
          const overflow = err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          const reason = overflow
            ? (args[0] === 'status' ? REASON_STATUS_OVER_BUDGET : REASON_GIT_FAILED)
            : (err.killed || err.signal ? REASON_GIT_TIMEOUT : REASON_GIT_FAILED)
          settled({
            ok: false,
            stdout: '',
            raw: Buffer.alloc(0),
            reason,
            stderr: readErrorStderr(err),
            ...(typeof err.code === 'number' ? { code: err.code } : {}),
            ...(overflow ? { overflow: true } : {}),
          })
          return
        }
        const raw = stdout ?? Buffer.alloc(0)
        settled({ ok: true, stdout: raw.toString('utf-8'), raw, reason: '', stderr: '' })
      },
    )
  })
}

/** 命令 cwd 相对仓库根的前缀（正斜杠，不含结尾斜杠）；仓库根本身是空串。 */
function pathspecOf(prefix: string): string[] {
  return prefix ? ['--', `${prefix}/`] : []
}

/**
 * 流式数命令子树里的跟踪文件数：一到上限就立刻 kill 进程，绝不等全量输出。
 * over=true 表示子树跟踪文件数已达上限，调用方按「超出快照预算」处理。
 */
function countTrackedFiles(gitRoot: string, prefix: string, timeoutMs: number): Promise<{ count: number; over: boolean; reason: string }> {
  return new Promise((settled) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('git', ['ls-files', '-z', ...pathspecOf(prefix)], {
        cwd: gitRoot,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', LC_ALL: 'C' },
      })
    } catch {
      settled({ count: -1, over: false, reason: REASON_GIT_FAILED })
      return
    }

    let count = 0
    let over = false
    let settledFlag = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (outcome: { count: number; over: boolean; reason: string }): void => {
      if (settledFlag) return
      settledFlag = true
      if (timer) clearTimeout(timer)
      settled(outcome)
    }
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // kill 失败也按超时上报
      }
      finish({ count, over: false, reason: REASON_GIT_TIMEOUT })
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte !== 0) continue
        count += 1
        if (count > MAX_TRACKED_FILES) {
          over = true
          try {
            child.kill('SIGKILL')
          } catch {
            // 已判定超预算，kill 失败无所谓
          }
          finish({ count, over: true, reason: '' })
          return
        }
      }
    })
    child.on('error', () => finish({ count: -1, over: false, reason: REASON_GIT_FAILED }))
    child.on('close', (code) => {
      if (over) return
      finish(code === 0 ? { count, over: false, reason: '' } : { count: -1, over: false, reason: REASON_GIT_FAILED })
    })
  })
}

interface TrackedCountEntry {
  /** -1 表示 ls-files 未取得。 */
  count: number
  over: boolean
  reason: string
  at: number
  /** 计数时生效的预算上限；预算变了旧条目就作废，避免把模式选错。 */
  limit: number
}

/** 子树跟踪文件计数按 `gitRoot + prefix` 缓存，避免每条命令都数一遍。 */
const trackedCountCache = new Map<string, TrackedCountEntry>()

async function getTrackedCount(gitRoot: string, prefix: string): Promise<TrackedCountEntry> {
  const key = `${compareKey(gitRoot)}\u0000${prefix}`
  const cached = trackedCountCache.get(key)
  // 预算变了就不认旧值：over 是按计数那一刻的上限算出来的，留着会把 mtime/status 模式选错
  if (cached && cached.limit === MAX_TRACKED_FILES && Date.now() - cached.at < TRACKED_LIST_TTL_MS) return cached
  const outcome = await countTrackedFiles(gitRoot, prefix, GIT_DEFAULT_TIMEOUT_MS)
  const entry: TrackedCountEntry = { ...outcome, at: Date.now(), limit: MAX_TRACKED_FILES }
  trackedCountCache.set(key, entry)
  return entry
}

/** 丢弃缓存（仅测试与预算变更后使用，避免上一条用例的预算影响下一条）。 */
export function clearTrackedCountCacheForTest(): void {
  trackedCountCache.clear()
}

/**
 * 解析 `status --porcelain=v1 -z`；条目数一到上限就停手（边算边停），
 * 重命名/复制的源路径单独算一条已删条目。
 */
function parseStatusEntries(raw: string, cap: number): { entries: ShellPreStatusEntry[]; over: boolean } {
  const fields = raw.split('\0').filter((field) => field.length > 0)
  const entries: ShellPreStatusEntry[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!
    if (field.length < 4) continue
    const indexStatus = field[0]!
    const worktreeStatus = field[1]!
    entries.push({ path: field.slice(3), indexStatus, worktreeStatus })
    if (indexStatus === 'R' || indexStatus === 'C') {
      const source = fields[++index]
      if (source) entries.push({ path: source, indexStatus: 'D', worktreeStatus: ' ' })
    }
    if (entries.length > cap) return { entries, over: true }
  }
  return { entries, over: false }
}

/** 取子树 status；条目超上限或输出爆缓冲都算「改动条目数超预算」。 */
async function readScopedStatus(gitRoot: string, prefix: string): Promise<{ entries: ShellPreStatusEntry[]; reason: string }> {
  const result = await runGit(['status', '--porcelain=v1', '-z', ...pathspecOf(prefix)], gitRoot, GIT_STATUS_TIMEOUT_MS)
  if (!result.ok) return { entries: [], reason: result.reason }
  const parsed = parseStatusEntries(result.stdout, MAX_STATUS_ENTRIES)
  return parsed.over
    ? { entries: [], reason: REASON_STATUS_OVER_BUDGET }
    : { entries: parsed.entries, reason: '' }
}

function statusMapOf(entries: ShellPreStatusEntry[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const entry of entries) map.set(entry.path, `${entry.indexStatus}${entry.worktreeStatus}`)
  return map
}

function isDirtyEntry(entry: ShellPreStatusEntry): boolean {
  return entry.indexStatus !== ' ' || entry.worktreeStatus !== ' '
}

/** 取一批文件的内容 hash；批量失败时逐个重试，缺失文件按「不存在」处理。 */
async function hashWorktreeFiles(gitRoot: string, paths: string[]): Promise<Map<string, string | null>> {
  const hashes = new Map<string, string | null>()
  if (paths.length === 0) return hashes

  for (let start = 0; start < paths.length; start += HASH_CHUNK_SIZE) {
    const chunk = paths.slice(start, start + HASH_CHUNK_SIZE)
    const result = await runGit(['hash-object', '--no-filters', '-t', 'blob', '--', ...chunk], gitRoot, GIT_DEFAULT_TIMEOUT_MS)
    if (result.ok) {
      const lines = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
      if (lines.length === chunk.length) {
        chunk.forEach((path, index) => hashes.set(path, lines[index] ?? null))
        continue
      }
    }
    for (const path of chunk) {
      const single = await runGit(['hash-object', '--no-filters', '-t', 'blob', '--', path], gitRoot, GIT_DEFAULT_TIMEOUT_MS)
      hashes.set(path, single.ok ? single.stdout.trim() || null : null)
    }
  }
  return hashes
}

function findPendingShellRecord(state: FileSnapshotState, toolCallId: string): FileSnapshotRecord | undefined {
  for (const record of [...state.records].reverse()) {
    if (isShellSnapshotRecord(record) && record.toolCallId === toolCallId && !record.committed) return record
  }
  return undefined
}

/** 记录数超上限时按最旧 seq 丢弃，并清掉只被它们引用的 blob。 */
function pruneShellRecords(sessionId: string, state: FileSnapshotState): void {
  const shellRecords = state.records.filter((record) => isShellSnapshotRecord(record))
  if (shellRecords.length <= MAX_SHELL_RECORDS) return
  const dropSeqs = new Set(shellRecords.sort((a, b) => a.seq - b.seq).slice(0, shellRecords.length - MAX_SHELL_RECORDS).map((record) => record.seq))
  state.records = state.records.filter((record) => !dropSeqs.has(record.seq))
  persistManifest(sessionId, state)
  removeOrphanBlobs(sessionId, state)
}

function pushShellRecord(sessionId: string, record: FileSnapshotRecord): void {
  const state = loadSnapshotState(sessionId)
  state.records.push(record)
  state.nextSeq += 1
  persistManifest(sessionId, state)
  pruneShellRecords(sessionId, state)
}

/** 续扫起点归一化：反斜杠换正斜杠、去掉首尾斜杠与空段；空串表示从头扫。 */
function normalizeResumeRel(rel: string | undefined): string {
  if (!rel) return ''
  return rel
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment && segment !== '.')
    .join('/')
}

/**
 * 非 git 目录部分快照的续扫账本（按「会话 + 扫描根」一条，落盘在同会话快照目录下）。
 * 部分快照记下截断目录，同 cwd 的下一次命令执行前从该点续扫，逐步把整棵子树补齐。
 */
interface DirScanResumeEntry {
  /** 下一次续扫的起点（相对扫描根，正斜杠）；空串表示这棵子树已经扫完。 */
  resumeFrom: string
  /** 累计完整走过的目录数。 */
  coveredDirs: number
  /** 已知目录总数下限（走过的 + 停在半路时已知还没走的）。 */
  totalDirs: number
  /** 累计覆盖到的文件前镜像；同一个路径保留最早那份，命令改过也不覆盖。 */
  covered: Record<string, ShellSubtreeEntry>
}

const DIR_SCAN_RESUME_FILE = 'dir-scan-resume.json'
/** 账本最多记多少个扫描根，超了丢掉最久没用的那条，避免长期跑无限涨。 */
const DIR_SCAN_RESUME_MAX_ROOTS = 64

function dirScanResumePath(sessionId: string): string {
  return join(resolveAgentFileSnapshotsDir(sessionId), DIR_SCAN_RESUME_FILE)
}

function readDirScanLedger(sessionId: string): Record<string, DirScanResumeEntry> {
  const file = dirScanResumePath(sessionId)
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, DirScanResumeEntry>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function loadDirScanResume(sessionId: string, scopeRoot: string): DirScanResumeEntry | null {
  return readDirScanLedger(sessionId)[compareKey(resolve(scopeRoot))] ?? null
}

/** 写入某条续扫账本；传 null 表示这棵子树扫完，从账本里去掉。 */
function saveDirScanResume(sessionId: string, scopeRoot: string, entry: DirScanResumeEntry | null): void {
  const ledger = readDirScanLedger(sessionId)
  const key = compareKey(resolve(scopeRoot))
  if (entry) {
    ledger[key] = entry
    const keys = Object.keys(ledger)
    if (keys.length > DIR_SCAN_RESUME_MAX_ROOTS) {
      for (const drop of keys.slice(0, keys.length - DIR_SCAN_RESUME_MAX_ROOTS)) delete ledger[drop]
    }
  } else {
    delete ledger[key]
  }
  try {
    mkdirSync(resolveAgentFileSnapshotsDir(sessionId), { recursive: true })
    writeFileSync(dirScanResumePath(sessionId), JSON.stringify(ledger), 'utf-8')
  } catch (error) {
    console.warn(`[命令快照] 写续扫账本失败 (${scopeRoot}):`, error)
  }
}

/** 子树遍历的结果：超预算时保留预算内已扫到的文件，并说明是哪道闸先停的手。 */
interface SubtreeScan {
  files: Map<string, ShellSubtreeEntry>
  over: boolean
  /** 超预算时先把遍历停下来的那道闸。 */
  truncatedBy: 'files' | 'bytes' | 'time' | null
  /** 实际扫到并记了条目（前镜像）的文件数。 */
  scanned: number
  /** 本次遍历的续扫起点（相对扫描根，正斜杠）；空串就是从头扫。 */
  resumedFromRel: string
  /** 本次完整走完的目录（相对扫描根，正斜杠；空串 = 扫描根自身）。 */
  coveredDirs: Set<string>
  /** 本次完整走完的目录数。 */
  dirsCompleted: number
  /** 停在半路时已知还没走的目录数（用于「已覆盖 M/N 目录」，是下限不是精确值）。 */
  dirsPending: number
  /** 截断发生在哪个目录（相对扫描根，正斜杠）；下一次续扫就从这里开始。 */
  stoppedAtRel: string
}

/**
 * 非 git 目录：对 root 子树做有预算的内容快照（同步遍历，四道闸任一超出立刻停手）。
 * storeBlobs=true 时把内容写进既有 blobs/ 内容寻址目录，已存在的 sha 不重复写。
 * 超预算不再整批作废：已扫到的文件照常返回，调用方按「部分快照」如实上报覆盖面。
 */
function scanSubtree(
  root: string,
  opts: { sessionId: string; storeBlobs: boolean; resumeFromRel?: string },
): SubtreeScan {
  const files = new Map<string, ShellSubtreeEntry>()
  const coveredDirs = new Set<string>()
  const started = Date.now()
  const resumedFromRel = normalizeResumeRel(opts.resumeFromRel)
  let totalBytes = 0
  let over = false
  let truncatedBy: 'files' | 'bytes' | 'time' | null = null
  let dirsCompleted = 0
  let dirsPending = 0
  let stoppedAtRel = ''

  /**
   * 续扫：只走位置 >= 起点的条目。起点落在某个目录更深处时（resume = `d3/x`），
   * 祖先目录 `d3` 本身不跳过 —— 进去以后下一层再按同样的规则筛。
   */
  const beforeResume = (rel: string): boolean =>
    resumedFromRel !== '' && rel < resumedFromRel && !resumedFromRel.startsWith(`${rel}/`)

  /** 本层从 index 起还剩多少个目录没走，用来给「已覆盖 M/N 目录」补分母（下限）。 */
  const pendingDirsFrom = (items: Dirent[], from: number): number =>
    items.slice(from).filter((item) => item.isDirectory()).length

  const stopHere = (rel: string, items: Dirent[], index: number, gate: 'files' | 'bytes' | 'time'): void => {
    over = true
    truncatedBy = truncatedBy ?? gate
    stoppedAtRel = rel
    dirsPending += pendingDirsFrom(items, index)
  }

  const walk = (dir: string, rel: string): boolean => {
    let items: Dirent[]
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      return true
    }
    // 遍历顺序必须稳定，续扫才认得「上一次停在哪个目录」。
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!
      if (Date.now() - started > DIR_SCAN_TIMEOUT_MS) {
        stopHere(rel, items, index, 'time')
        return false
      }
      const childRel = rel ? `${rel}/${item.name}` : item.name
      if (hasSkippedPathSegment(childRel)) continue
      if (beforeResume(childRel)) continue
      const absolute = join(dir, item.name)
      // 不跟踪软链目标、不进符号链接目录，避免越界与环路。
      if (item.isSymbolicLink()) continue
      if (item.isDirectory()) {
        if (!walk(absolute, childRel)) {
          dirsPending += pendingDirsFrom(items, index)
          return false
        }
        continue
      }
      if (!item.isFile()) continue
      let size = 0
      let mtimeMs = 0
      try {
        const stat = statSync(absolute)
        size = stat.size
        mtimeMs = stat.mtimeMs
      } catch {
        continue
      }
      if (files.size + 1 > MAX_DIR_FILES) {
        stopHere(rel, items, index, 'files')
        return false
      }
      if (totalBytes + size > MAX_DIR_BYTES) {
        stopHere(rel, items, index, 'bytes')
        return false
      }
      if (size > MAX_SNAPSHOT_BYTES) {
        // 单文件超上限只跳这一个，后面的文件照常在预算内快照。
        continue
      }
      let content: Buffer
      try {
        content = readFileSync(absolute)
      } catch {
        continue
      }
      const hash = createHash('sha1').update(content).digest('hex')
      if (opts.storeBlobs) writeBlob(opts.sessionId, content)
      totalBytes += size
      files.set(childRel, { size, mtimeMs, hash })
    }
    coveredDirs.add(rel)
    dirsCompleted += 1
    return true
  }

  walk(root, '')
  return { files, over, truncatedBy, scanned: files.size, resumedFromRel, coveredDirs, dirsCompleted, dirsPending, stoppedAtRel }
}

/** mtime 窗口模式的候选：扫描时看到的、mtime 落在窗口内的路径。 */
interface MtimeHit {
  /** 相对扫描根的正斜杠路径。 */
  rel: string
  /** 枚举到之后 stat 时还在不在（命令刚好删掉它是极窄竞态，仍要按「被命令删除」处理）。 */
  exists: boolean
}

/**
 * mtime 窗口模式的命令后遍历：dirent 优先，跳过 node_modules/.git/符号链接目录，
 * 只收集 mtimeMs >= windowStartMs 的候选。命中数 / 扫描条目数 / 墙上时间三道闸，
 * 任一超出立刻停手并如实报超预算（已确认的候选照常返回，不做整体放弃）。
 */
function scanByMtime(root: string, windowStartMs: number): { hits: MtimeHit[]; scanned: number; over: boolean } {
  const hits: MtimeHit[] = []
  const started = Date.now()
  let scanned = 0
  let over = false

  const walk = (dir: string, rel: string): boolean => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return true
    }
    for (const entry of entries) {
      if (hits.length >= MTIME_MAX_HITS || scanned >= MTIME_MAX_ENTRIES || Date.now() - started >= MTIME_SCAN_TIMEOUT_MS) {
        over = true
        return false
      }
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (hasSkippedPathSegment(childRel)) continue
      scanned += 1
      if (entry.isSymbolicLink()) continue
      const childAbs = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!walk(childAbs, childRel)) return false
        continue
      }
      if (!entry.isFile()) continue
      try {
        const stat = statSync(childAbs)
        if (stat.mtimeMs >= windowStartMs) hits.push({ rel: childRel, exists: true })
      } catch {
        hits.push({ rel: childRel, exists: false })
      }
    }
    return true
  }

  walk(root, '')
  return { hits, scanned, over }
}

/** 记录命令前的文件状态；任何异常都不得让工具失败。 */
export async function recordShellPreImage(input: ShellSnapshotContext): Promise<void> {
  const base = {
    seq: 0,
    toolCallId: input.toolCallId,
    toolName: SHELL_SNAPSHOT_TOOL_NAME,
    filePath: '',
    committed: false,
    // 命令快照不是单文件写入，existed 仅为兼容既有 manifest 结构。
    existed: false,
    cwd: input.cwd,
  }
  const nextSeq = (): number => loadSnapshotState(input.sessionId).nextSeq
  try {
    applySnapshotBudgetFromSettings()
    // 允许目录前缀（settings.agentShellSnapshotRoots）：非空且 cwd 不在任何前缀下时完全不做快照。
    const scope = resolveSnapshotScopeRoot(input.cwd)
    if (!scope) return
    // 扫描根取该前缀本身；留空时保持「命令 cwd 即快照根」的现状。
    const scopeRoot = scope.scopeRoot

    // 用 --show-cdup 而不是 --show-toplevel：git 会把路径规范化成另一种写法（长名/8.3、正斜杠），
    // 从调用方给的 cwd 往上回推才能保住调用方的路径写法，显示与去重才对得上。
    const cdup = await runGit(['rev-parse', '--show-cdup'], input.cwd, GIT_DEFAULT_TIMEOUT_MS)
    if (!cdup.ok) {
      // git 本身超时 / 不可用与「不是仓库」是两件事：前者如实报未快照，后者才走子树内容快照。
      if (!GIT_NOT_A_REPO.test(cdup.stderr)) {
        pushShellRecord(input.sessionId, {
          ...base,
          seq: nextSeq(),
          filePath: scopeRoot,
          mode: 'dir',
          gitRoot: scopeRoot,
          head: '',
          notSnapshotReason: cdup.reason,
        })
        return
      }
      // 非 git 目录：对扫描根子树做预算内的内容快照。超预算不再整条放弃，改成部分快照 + 如实上报覆盖面。
      // 部分快照记下截断目录，同 cwd 的下一次命令执行前从该点续扫，逐步把整棵子树补全；扫完才取消 partial。
      const resume = loadDirScanResume(input.sessionId, scopeRoot)
      const scan = scanSubtree(scopeRoot, {
        sessionId: input.sessionId,
        storeBlobs: true,
        resumeFromRel: resume?.resumeFrom ?? '',
      })
      // 累计前镜像：这一轮新覆盖到的目录并进来；同一个路径保留最早那份，命令改过也不覆盖。
      const covered: Record<string, ShellSubtreeEntry> = { ...(resume?.covered ?? {}) }
      for (const [path, entry] of scan.files) {
        if (Object.prototype.hasOwnProperty.call(covered, path)) continue
        covered[path] = entry
      }
      const coveredDirs = (resume?.coveredDirs ?? 0) + scan.dirsCompleted
      // 累计条目到上限就不再继续攒（退回从头重扫的部分快照），避免 manifest 无限涨。
      const partial = scan.over || Object.keys(covered).length > MAX_DIR_RESUME_ENTRIES
      const resumedFromAbs = resolve(scopeRoot, scan.stoppedAtRel)
      if (!partial) saveDirScanResume(input.sessionId, scopeRoot, null)
      else {
        saveDirScanResume(input.sessionId, scopeRoot, {
          resumeFrom: scan.stoppedAtRel,
          coveredDirs,
          totalDirs: Math.max(coveredDirs + scan.dirsPending, resume?.totalDirs ?? 0),
          covered,
        })
      }
      pushShellRecord(input.sessionId, {
        ...base,
        seq: nextSeq(),
        filePath: scopeRoot,
        mode: 'dir',
        gitRoot: scopeRoot,
        head: '',
        subtreePre: covered,
        ...(partial
          ? {
              partial: true,
              dirScanTruncatedBy: scan.truncatedBy ?? 'files',
              dirScanned: scan.scanned,
              dirScanResumedFrom: resumedFromAbs,
              dirDirsCovered: coveredDirs,
              dirDirsTotal: Math.max(coveredDirs + scan.dirsPending, resume?.totalDirs ?? 0),
            }
          : {}),
        committed: false,
      })
      return
    }

    const gitRoot = resolve(input.cwd, cdup.stdout.trim())
    // 配置的前缀落在仓库里时把快照范围放大到该前缀；前缀在仓库之上（仓库是它的子目录）时仍按命令 cwd，
    // 免得快照范围莫名其妙扩到整个磁盘。
    const scopeDir = isWithin(gitRoot, scopeRoot) ? scopeRoot : input.cwd
    const prefix = relative(gitRoot, scopeDir).split(sep).join('/')
    const root = { ...base, filePath: gitRoot, gitRoot, prefix }

    const tracked = await getTrackedCount(gitRoot, prefix)
    if (tracked.count < 0) {
      pushShellRecord(input.sessionId, {
        ...root,
        seq: nextSeq(),
        mode: 'git' as const,
        head: '',
        notSnapshotReason: tracked.reason === REASON_GIT_TIMEOUT ? REASON_GIT_TIMEOUT : REASON_GIT_FAILED,
      })
      return
    }
    // 子树跟踪文件数超预算：先记下，取到 preHead 后降级成 mtime 窗口模式；取不到才如实报未快照。
    let degradeToMtime = tracked.over || tracked.count > MAX_TRACKED_FILES

    const headResult = await runGit(['rev-parse', 'HEAD'], gitRoot, GIT_DEFAULT_TIMEOUT_MS)
    const head = headResult.ok ? headResult.stdout.trim() : ''

    let preEntries: ShellPreStatusEntry[] = []
    if (!degradeToMtime) {
      const pre = await readScopedStatus(gitRoot, prefix)
      // status 条目数超预算同样降级 mtime；git 自身超时/失败没有降级价值，如实报未快照。
      if (pre.reason === REASON_STATUS_OVER_BUDGET) {
        degradeToMtime = true
      } else if (pre.reason) {
        pushShellRecord(input.sessionId, {
          ...root,
          seq: nextSeq(),
          mode: 'git' as const,
          head: '',
          notSnapshotReason: pre.reason === REASON_GIT_TIMEOUT ? REASON_GIT_TIMEOUT : pre.reason,
        })
        return
      } else {
        preEntries = pre.entries
      }
    }

    if (degradeToMtime) {
      if (!head) {
        pushShellRecord(input.sessionId, {
          ...root,
          seq: nextSeq(),
          mode: 'git' as const,
          head: '',
          notSnapshotReason: REASON_MTIME_NO_HEAD,
        })
        return
      }
      // 严格模式（settings.agentShellStrictSnapshot）：降级成 mtime 之前，先对扫描根做一次带预算的命令前内容扫描。
      // 扫完（没超预算）就把内容存进 blobs/，mtime 模式里「preHead 没这个路径」的未跟踪文件因此有命令前内容可用；
      // 扫描本身超预算则彻底退回原有 mtime 降级（不保留半成品前镜像，避免把「没扫到」误判成「命令新建」）。
      let strictScan: SubtreeScan | null = null
      if (getSettings().agentShellStrictSnapshot === true) {
        const scanRoot = prefix ? resolve(gitRoot, prefix) : gitRoot
        strictScan = scanSubtree(scanRoot, { sessionId: input.sessionId, storeBlobs: true })
      }
      // mtime 窗口模式：命令前不做任何整仓枚举，只记窗口起点（命令开始时刻减去时钟误差）。
      pushShellRecord(input.sessionId, {
        ...root,
        seq: nextSeq(),
        mode: 'mtime',
        head,
        windowStartMs: Date.now() - MTIME_CLOCK_SKEW_MS,
        ...(strictScan && !strictScan.over
          ? {
              strictPre: true,
              subtreePre: Object.fromEntries(strictScan.files) as Record<string, ShellSubtreeEntry>,
            }
          : strictScan
            ? { strictOver: true, strictScanned: strictScan.scanned }
            : {}),
        committed: false,
      })
      return
    }

    const record: FileSnapshotRecord = {
      ...root,
      seq: nextSeq(),
      mode: 'git' as const,
      head,
      preStatus: preEntries,
      preBlobs: {},
      committed: false,
    }

    // 只有命令执行前就已经脏/未跟踪的文件才存内容；干净跟踪文件回退时现取 preHead，零拷贝。
    let stored = 0
    let truncated = false
    for (const entry of preEntries) {
      if (!isDirtyEntry(entry) || hasSkippedPathSegment(entry.path)) continue
      if (entry.worktreeStatus === 'D') continue
      if (stored >= MAX_PRE_BLOB_FILES) {
        truncated = true
        break
      }
      const absolute = resolve(gitRoot, entry.path)
      try {
        const stat = statSync(absolute)
        if (!stat.isFile()) continue
        if (stat.size > MAX_SNAPSHOT_BYTES) continue
        record.preBlobs![entry.path] = writeBlob(input.sessionId, readFileSync(absolute))
        stored += 1
      } catch {
        // 取不到内容就不存 blob，回退时按「内容未快照」如实上报
      }
    }
    if (truncated) record.blobsTruncated = true
    if (Object.keys(record.preBlobs!).length === 0) delete record.preBlobs

    pushShellRecord(input.sessionId, record)
  } catch (error) {
    console.warn(`[命令快照] 记录前镜像失败 (${input.toolCallId}):`, error)
  }
}

export interface CommitShellPreImageInput extends ShellSnapshotContext {
  /** 命令被 abort 时跳过取命令后的 status，避免拖慢中止响应。 */
  aborted: boolean
}

/** 逐文件判定「命令前该路径是否已在 preHead 里」。 */
type PreTrackedVerdict = 'tracked' | 'absent' | 'unknown'

/** 这些 git 报错都表示「该路径不在该提交里」，不是仓库异常。 */
const GIT_PATH_NOT_IN_COMMIT = /does not exist in|exists on disk, but not in|Not a valid object name/i

async function isTrackedAtPreHead(gitRoot: string, head: string, path: string): Promise<PreTrackedVerdict> {
  const result = await runGit(['cat-file', '-e', `${head}:${path}`], gitRoot, GIT_DEFAULT_TIMEOUT_MS)
  if (result.ok) return 'tracked'
  // 超时或仓库异常时不猜：调用方按「无法确认」记 skipped。
  if (result.reason === REASON_GIT_TIMEOUT) return 'unknown'
  return GIT_PATH_NOT_IN_COMMIT.test(result.stderr) ? 'absent' : 'unknown'
}

/**
 * 枚举候选（相对 gitRoot，正斜杠）：命令后仍被跟踪的文件 + preHead 里的跟踪文件。
 * 前者用 `ls-files`，后者用 `ls-tree -r --name-only` —— 命令可能把某个跟踪文件从索引和工作区
 * 一起删掉再 commit，这时 ls-files 已经看不见它，只有 preHead 的树还能认出它曾经被跟踪。
 * 两条都是只读子命令、带超时；条数超上限就截断并把 over 交回调用方如实上报。
 */
async function listTrackedCandidates(
  gitRoot: string,
  prefix: string,
  preHead: string,
  limit: number,
): Promise<{ paths: string[]; over: boolean }> {
  const paths: string[] = []
  const seenPath = new Set<string>()
  let over = false
  const collect = (listing: Awaited<ReturnType<typeof runGit>>): void => {
    if (!listing.ok) return
    for (const line of listing.stdout.split('\n')) {
      const path = line.trim()
      if (!path || seenPath.has(path)) continue
      if (paths.length >= limit) {
        over = true
        return
      }
      seenPath.add(path)
      paths.push(path)
    }
  }
  collect(await runGit(['ls-files', ...pathspecOf(prefix)], gitRoot, GIT_STATUS_TIMEOUT_MS))
  if (preHead) {
    collect(await runGit(['ls-tree', '-r', '--name-only', preHead, ...pathspecOf(prefix)], gitRoot, GIT_STATUS_TIMEOUT_MS))
  }
  return { paths, over }
}

/** 命令返回后取第二次 status / 子树状态，比对出被碰过的文件并分类还原依据。 */
export async function commitShellPreImage(input: CommitShellPreImageInput): Promise<void> {
  try {
    applySnapshotBudgetFromSettings()
    const state = loadSnapshotState(input.sessionId)
    const record = findPendingShellRecord(state, input.toolCallId)
    if (!record) return

    const finalize = (patch: Partial<FileSnapshotRecord>): void => {
      state.records = state.records.map((item) => (item === record ? { ...item, ...patch, committed: true, committedAt: Date.now() } : item))
      persistManifest(input.sessionId, state)
      pruneShellRecords(input.sessionId, state)
    }

    if (record.notSnapshotReason) {
      finalize({})
      return
    }
    if (input.aborted) {
      finalize({ postStatusFailed: true, notSnapshotReason: REASON_ABORTED, touched: [] })
      return
    }

    const root = record.gitRoot!
    const touchedPaths: string[] = []
    const seen = new Set<string>()
    const pushTouched = (path: string): void => {
      if (seen.has(path) || hasSkippedPathSegment(path)) return
      seen.add(path)
      touchedPaths.push(path)
    }

    // ===== 非 git 子树模式：用后置遍历比对前镜像，得出 touched =====
    if (record.mode === 'dir') {
      const post = scanSubtree(root, { sessionId: input.sessionId, storeBlobs: false })
      const preFiles = record.subtreePre ?? {}
      // 前镜像或命令后遍历任一方只覆盖了预算内部分 → 这条记录是部分快照，逐条如实上报。
      // partial 只看命令前那次快照的累计覆盖（续扫补全后就不再是部分快照）。
      // 命令后遍历超预算不改变这一点：下面判删除时本来就用 post.over 挡住了「扫不到 ≠ 被删」。
      const partial = record.partial === true
      const partialPatch: Partial<FileSnapshotRecord> = partial
        ? {
            partial: true,
            dirScanTruncatedBy: record.dirScanTruncatedBy ?? post.truncatedBy ?? 'files',
            dirScanned: Math.max(record.dirScanned ?? 0, post.scanned),
          }
        : {}
      const touched: ShellTouchedFile[] = []
      for (const [path, preEntry] of Object.entries(preFiles)) {
        const postEntry = post.files.get(path)
        if (!postEntry) {
          // 命令把该文件删了：回退时把前镜像写回。
          // 部分快照下「post 里看不见」也可能是遍历没扫到，不能当成删除；只有整树都扫过才敢判删除。
          if (post.over) continue
          touched.push({ path, kind: 'pre-blob', blob: preEntry.hash, preKind: 'blob', postExists: false })
        } else if (postEntry.hash !== preEntry.hash) {
          touched.push({ path, kind: 'pre-blob', blob: preEntry.hash, preKind: 'blob', postExists: true, postHash: postEntry.hash })
        }
      }
      for (const [path, postEntry] of post.files) {
        if (Object.prototype.hasOwnProperty.call(preFiles, path)) continue
        // 前镜像遍历超预算时，「pre 里没有」不代表命令新建了它——可能是压根没扫到，绝不能因此删用户文件。
        if (record.partial === true) {
          touched.push({ path, kind: 'missing', preKind: 'unknown', reason: REASON_DIR_PARTIAL_NEW, postExists: true, postHash: postEntry.hash })
          continue
        }
        touched.push({ path, kind: 'new', preKind: 'unknown', postExists: true, postHash: postEntry.hash })
      }
      if (touched.length > MAX_TOUCHED_FILES) {
        // 改动条目都超还原预算了，前镜像 blob 也不再有用，清成空表让孤儿清理回收。
        finalize({ touchedOverflow: true, touched: [], subtreePre: {} })
        return
      }
      finalize({ touched, ...partialPatch })
      return
    }

    // ===== mtime 窗口模式：整仓枚举超预算，只按 mtime 窗口取候选，再逐个用 preHead 精确过滤 =====
    if (record.mode === 'mtime') {
      const preHead = record.head ?? ''
      const prefix = record.prefix ?? ''
      const scanRoot = prefix ? resolve(root, prefix) : root
      const scan = scanByMtime(scanRoot, record.windowStartMs ?? 0)
      const budget = { mtimeOver: scan.over, mtimeScanned: scan.scanned }

      const candidates: Array<{ path: string; postExists: boolean }> = []
      for (const hit of scan.hits) {
        const path = prefix ? `${prefix}/${hit.rel}` : hit.rel
        if (hasSkippedPathSegment(path)) continue
        candidates.push({ path, postExists: hit.exists })
      }
      if (candidates.length > MAX_TOUCHED_FILES) {
        finalize({ touchedOverflow: true, touched: [], ...budget })
        return
      }

      const hashes = await hashWorktreeFiles(root, candidates.filter((item) => item.postExists).map((item) => item.path))
      const touched: ShellTouchedFile[] = []
      for (const candidate of candidates) {
        const postHash = hashes.get(candidate.path) ?? undefined
        const tail = { postExists: candidate.postExists, ...(postHash ? { postHash } : {}) }
        if (!preHead) {
          touched.push({ path: candidate.path, kind: 'missing', reason: '该仓库没有可用 HEAD，无法确认命令前的内容', ...tail })
          continue
        }
        const verdict = await isTrackedAtPreHead(root, preHead, candidate.path)
        if (verdict === 'unknown') {
          touched.push({ path: candidate.path, kind: 'missing', preKind: 'unknown', reason: REASON_CAT_FILE_FAILED, ...tail })
          continue
        }
        if (verdict === 'absent') {
          // preHead 里没有这个路径 = 命令前它就是个未跟踪文件。
          const strictEntry = record.strictPre === true
            ? record.subtreePre?.[prefix && candidate.path.startsWith(`${prefix}/`) ? candidate.path.slice(prefix.length + 1) : candidate.path]
            : undefined
          if (strictEntry) {
            // 严格模式：那次命令前扫描是完整的，这个未跟踪文件的命令前内容已经进了 blobs/，直接按它还原。
            touched.push({
              path: candidate.path,
              kind: 'pre-blob',
              blob: strictEntry.hash,
              preKind: 'blob',
              strictUntracked: true,
              postExists: candidate.postExists,
              ...(postHash ? { postHash } : {}),
            })
            continue
          }
          if (record.strictPre === true) {
            // 严格模式且扫描完整：命令前压根没有这个路径 = 这条命令新建的，回退时可以删掉它。
            if (candidate.postExists) touched.push({ path: candidate.path, kind: 'new', preKind: 'unknown', strictUntracked: true, ...tail })
            continue
          }
          // 默认模式不做命令前扫描，「命令前已存在」与「命令新建」两种情况无法区分，因此既不冒充前镜像、也绝不删它。
          if (candidate.postExists) touched.push({ path: candidate.path, kind: 'missing', preKind: 'unknown', reason: REASON_MTIME_UNTRACKED, ...tail })
          continue
        }
        if (!candidate.postExists) {
          // 已跟踪但当前不在了（命令删掉/扫描间隙消失）→ 回退时按 preHead 重建。
          touched.push({ path: candidate.path, kind: 'head', preKind: 'head', ...tail })
          continue
        }
        // 关键去噪：命令前版本与当前内容行尾归一后相等，说明这条命令根本没改它，只是 mtime 被顺手刷新。
        const showResult = await runGit(['show', `${preHead}:${candidate.path}`], root, GIT_DEFAULT_TIMEOUT_MS)
        if (!showResult.ok) {
          touched.push({ path: candidate.path, kind: 'missing', preKind: 'unknown', reason: 'git show 取命令前版本失败，无法确认命令前的内容', ...tail })
          continue
        }
        try {
          const current = readFileSync(resolve(root, candidate.path))
          if (toLFText(stripBom(current).toString('utf-8')) === toLFText(stripBom(showResult.raw).toString('utf-8'))) continue
        } catch {
          // 读不到当前内容就照常记一条 head，交给还原阶段的漂移校验处理
        }
        touched.push({ path: candidate.path, kind: 'head', preKind: 'head', ...tail })
      }
      finalize({ touched, ...budget })
      return
    }

    // ===== git 模式：pathspec 限定的后置 status + postHead =====
    const post = await readScopedStatus(root, record.prefix ?? '')
    if (post.reason) {
      finalize({ postStatusFailed: true, notSnapshotReason: REASON_POST_STATUS_FAILED, touched: [] })
      return
    }
    const postHeadResult = await runGit(['rev-parse', 'HEAD'], root, GIT_DEFAULT_TIMEOUT_MS)
    const postHead = postHeadResult.ok ? postHeadResult.stdout.trim() : ''

    const preEntries = record.preStatus ?? []
    const preMap = statusMapOf(preEntries)
    const preByPath = new Map(preEntries.map((entry) => [entry.path, entry]))
    const postMap = statusMapOf(post.entries)

    for (const entry of post.entries) {
      if (preMap.get(entry.path) !== `${entry.indexStatus}${entry.worktreeStatus}`) pushTouched(entry.path)
    }
    for (const entry of preEntries) {
      if (!postMap.has(entry.path)) pushTouched(entry.path)
    }

    const preBlobs = record.preBlobs ?? {}
    // 命令前已脏的文件，两次 status 形态可能一模一样（都还是 M），只能拿内容 sha1 和 preBlob 名比对补上。
    for (const [path, blob] of Object.entries(preBlobs)) {
      if (seen.has(path)) continue
      try {
        if (createHash('sha1').update(readFileSync(resolve(root, path))).digest('hex') !== blob) pushTouched(path)
      } catch {
        // 现在读不到就算没被这条命令碰到，交给 status 差异判断。
      }
    }

    if (touchedPaths.length > MAX_TOUCHED_FILES) {
      finalize({ touchedOverflow: true, touched: [] })
      return
    }

    // 命令自己可能动了 HEAD/index，因此一律用命令前的 preHead 做逐文件判定与取内容。
    const preHead = record.head ?? ''

    // L7：命令自己 add + commit 掉改动时，前后两次 status 都是干净的，上面三路都看不见它的改动集。
    // 只要 HEAD 动过，就把「命令前后都被跟踪」的文件用 ls-files 枚举出来当候选，逐个拿 preHead 版本比对内容。
    const headMoved = !!postHead && !!preHead && postHead !== preHead
    let headMovedCandidatesOver = false
    if (headMoved) {
      const listed = await listTrackedCandidates(root, record.prefix ?? '', preHead, MAX_HEAD_MOVED_CANDIDATES)
      // 候选超预算：退回现有 touched 集合，并在这条记录上如实标注只覆盖了一部分。
      if (listed.over) headMovedCandidatesOver = true
      for (const path of listed.paths) {
        if (seen.has(path) || hasSkippedPathSegment(path)) continue
        // 已经被 status 差异或前镜像 blob 覆盖的路径不重复判定。
        if (preMap.has(path) || preBlobs[path]) continue
        const verdict = await isTrackedAtPreHead(root, preHead, path)
        // preHead 里没这个路径 = 命令前它还不存在，不属于「命令前后都存在的跟踪文件」。
        if (verdict !== 'tracked') continue
        const absolute = resolve(root, path)
        let postExists = false
        try {
          postExists = statSync(absolute).isFile()
        } catch {
          postExists = false
        }
        if (postExists) {
          const showResult = await runGit(['show', `${preHead}:${path}`], root, GIT_DEFAULT_TIMEOUT_MS)
          if (!showResult.ok) continue
          try {
            const current = readFileSync(absolute)
            if (toLFText(stripBom(current).toString('utf-8')) === toLFText(stripBom(showResult.raw).toString('utf-8'))) continue
          } catch {
            // 读不到当前内容照样记一条 head，交给还原阶段的漂移校验处理
          }
        }
        // 内容和 preHead 不一样（或已被命令删掉）= 那次 commit 藏起来的改动，回退时按 preHead 版本还原。
        pushTouched(path)
        if (touchedPaths.length > MAX_TOUCHED_FILES) break
      }
      if (touchedPaths.length > MAX_TOUCHED_FILES) {
        finalize({ touchedOverflow: true, touched: [] })
        return
      }
    }

    const hashes = await hashWorktreeFiles(root, touchedPaths.filter((path) => existsSync(resolve(root, path))))

    const touched: ShellTouchedFile[] = []
    for (const path of touchedPaths) {
      const absolute = resolve(root, path)
      let postExists = false
      try {
        postExists = statSync(absolute).isFile()
      } catch {
        postExists = false
      }
      const postHash = hashes.get(path) ?? undefined
      const tail = { postExists, ...(postHash ? { postHash } : {}) }
      const preBlob = preBlobs[path]
      if (preBlob) {
        touched.push({ path, kind: 'pre-blob', blob: preBlob, preKind: 'blob', ...tail })
        continue
      }
      const preEntry = preByPath.get(path)
      if (preEntry) {
        // 命令前该路径已在改动集里（脏/未跟踪）却没存内容，不能拿 HEAD 版本冒充它的前镜像。
        touched.push({ path, kind: 'missing', preKind: 'unknown', reason: REASON_DIRTY_WITHOUT_BLOB, ...tail })
        continue
      }
      if (!preHead) {
        touched.push({ path, kind: 'missing', preKind: 'unknown', reason: '该仓库没有可用 HEAD，无法确认命令前的内容', ...tail })
        continue
      }
      const verdict = await isTrackedAtPreHead(root, preHead, path)
      if (verdict === 'tracked') {
        // 命令前是已跟踪且干净的文件，前镜像就是 preHead 版本，零拷贝。
        touched.push({ path, kind: 'head', preKind: 'head', ...tail })
      } else if (verdict === 'absent') {
        touched.push({ path, kind: 'new', preKind: 'unknown', ...tail })
      } else {
        touched.push({ path, kind: 'missing', preKind: 'unknown', reason: REASON_CAT_FILE_FAILED, ...tail })
      }
    }

    finalize({
      touched,
      ...(postHead ? { postHead } : {}),
      headMoved,
      ...(headMovedCandidatesOver ? { headMovedCandidatesOver: true } : {}),
    })
  } catch (error) {
    console.warn(`[命令快照] 采集命令后状态失败 (${input.toolCallId}):`, error)
  }
}

export interface RestoreShellSnapshotsInput {
  sessionId: string
  /** 边界之后已提交的命令快照记录。 */
  records: FileSnapshotRecord[]
  /** 本轮已被 Write/Edit 快照或历史 Edit 重放处理过的文件（compareKey），不重复还原。 */
  handledPaths: Set<string>
  cwd?: string
}

export interface RestoreShellSnapshotsResult {
  filesChanged: string[]
  skipped: Array<{ filePath: string; reason: string }>
  /** 实际写回/删除的文件，供上层写恢复日志（撤销回退用）。 */
  restored: Array<{ absolute: string; before: Buffer | null; after: Buffer | null }>
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])

function hasBom(content: Buffer): boolean {
  return content.length >= 3 && content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf
}

function stripBom(content: Buffer): Buffer {
  return hasBom(content) ? content.subarray(3) : content
}

/** 文本内容里 CRLF 与裸 LF 的条数，用于判定该文件的主行尾。 */
function countEndings(content: Buffer): { crlf: number; lf: number } {
  let crlf = 0
  let lf = 0
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== 0x0a) continue
    if (index > 0 && content[index - 1] === 0x0d) crlf += 1
    else lf += 1
  }
  return { crlf, lf }
}

function toCRLFText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
}

function toLFText(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

/** 文件不存在时，按 .gitattributes / core.autocrlf 猜主行尾；读不到就退化成 LF 并注明。 */
async function detectFallbackEol(gitRoot: string, path: string): Promise<{ eol: 'LF' | 'CRLF'; noted: boolean }> {
  const fileName = path.split('/').pop() ?? path
  const dirPrefix = `${path.split('/').slice(0, -1).join('/')}/`
  try {
    const attributes = readFileSync(join(gitRoot, '.gitattributes'), 'utf-8')
    for (const line of attributes.split('\n')) {
      const rule = line.trim()
      if (!rule || rule.startsWith('#')) continue
      const [pattern, ...attrs] = rule.split(/\s+/)
      const eol = attrs.find((attr) => attr.startsWith('eol='))?.slice(4)
      if (eol !== 'crlf' && eol !== 'lf') continue
      // 只认「整仓通配」「纯文件名」和「目录/文件名」三种够用的写法，其它复杂 pattern 不猜。
      const matched = pattern === '*' || pattern === fileName || pattern === `${dirPrefix}${fileName}`
      if (matched) return { eol: eol === 'crlf' ? 'CRLF' : 'LF', noted: false }
    }
  } catch {
    // 没有 .gitattributes 或读不到，继续看 core.autocrlf
  }
  const config = await runGit(['config', '--get', 'core.autocrlf'], gitRoot, GIT_DEFAULT_TIMEOUT_MS)
  const value = config.ok ? config.stdout.trim().toLowerCase() : ''
  if (value === 'true') return { eol: 'CRLF', noted: false }
  if (value === 'input' || value === 'false') return { eol: 'LF', noted: false }
  return { eol: 'LF', noted: true }
}

interface HeadRestorePlan {
  /** 非空说明不该覆写，直接把这句写进 skipped 原因。 */
  skip?: string
  content?: Buffer
  /** 是否真的做过行尾转换（决定 filesChanged 项要不要标注）。 */
  converted?: boolean
  /** 行尾策略读不到时的附加说明。 */
  note?: string
}

/**
 * 用 preHead 内容覆回单个文件，兼顾 autocrlf / clean 带来的行尾差异。
 * 归一化后只差行尾 → 不覆写；需要覆写 → 保留当前 BOM 有无、按当前主行尾转换。
 */
async function buildHeadRestoreContent(
  gitRoot: string,
  path: string,
  headRaw: Buffer,
  current: Buffer | null,
): Promise<HeadRestorePlan> {
  const headBody = stripBom(headRaw)
  const headText = headBody.toString('utf-8')
  if (current) {
    const currentBody = stripBom(current)
    // 归一化比较：只差行尾说明这条命令实际没改内容，不该覆写用户文件。
    if (toLFText(currentBody.toString('utf-8')) === toLFText(headText)) return { skip: REASON_EOL_ONLY_DIFF }
    const { crlf, lf } = countEndings(currentBody)
    const text = crlf > 0 && crlf >= lf ? toCRLFText(headText) : toLFText(headText)
    const buffer = Buffer.from(text, 'utf-8')
    return {
      content: hasBom(current) ? Buffer.concat([UTF8_BOM, buffer]) : buffer,
      converted: text !== headText,
    }
  }
  // 文件已被命令删掉：只能按 .gitattributes / core.autocrlf 推主行尾。
  const fallback = await detectFallbackEol(gitRoot, path)
  const text = fallback.eol === 'CRLF' ? toCRLFText(headText) : toLFText(headText)
  return {
    content: Buffer.from(text, 'utf-8'),
    converted: text !== headText,
    ...(fallback.noted ? { note: EOL_FALLBACK_NOTE } : {}),
  }
}

/** 把「由 git HEAD 还原」「按当前行尾还原」与行尾策略说明拼进 filesChanged 项。 */
function labelHeadRestore(shown: string, plan: HeadRestorePlan): string {
  return `${shown}${HEAD_RESTORE_SUFFIX}${plan.converted ? EOL_CONVERTED_SUFFIX : ''}${plan.note ?? ''}`
}

/**
 * 一条命令快照记录里某个文件的前镜像候选。
 * 上层（agent-file-snapshot）拿它和同文件的 Write/Edit 记录合并成一条按 seq 降序的还原链。
 */
export interface ShellRestoreCandidate {
  record: FileSnapshotRecord
  file: ShellTouchedFile
}

/** 单个候选的处理结果。 */
export interface ShellCandidateOutcome {
  /** restored = 已落盘；noop = 该候选没有需要还原的东西；skipped = 还原不了，原因见 reason。 */
  status: 'restored' | 'noop' | 'skipped'
  absolute: string
  /** 相对会话 cwd 的显示路径。 */
  shown: string
  /** filesChanged 项要挂的来源标注（含括号）。 */
  suffixes: string[]
  /** status === 'skipped' 时的原因。 */
  reason?: string
  /**
   * 保守策略下没覆回的那份前镜像（git 模式「命令前已脏」）。
   * 合并链不再拿它比 hash：链的先后由 tool_call 位置决定，它只用于把这份前镜像继续带给上层做可取回说明。
   */
  deferredPreImage?: Buffer
  /** 保守不覆回时那份前镜像在 pending/ 里的可取回路径。 */
  deferredPendingPath?: string
  /** 文件当前状态已经偏离这条记录认定的「命令执行完的状态」，合并链不能再往前取更早的前镜像。 */
  drifted?: boolean
  /** 落盘前后的内容，供上层写恢复日志；仅 restored 有值。 */
  before?: Buffer | null
  after?: Buffer | null
  /** pending/ 超总量上限被丢掉的前镜像 rel。 */
  droppedPendingRels: string[]
}

function noopOutcome(absolute: string, shown: string): ShellCandidateOutcome {
  return { status: 'noop', absolute, shown, suffixes: [], droppedPendingRels: [] }
}

function skippedOutcome(
  absolute: string,
  shown: string,
  reason: string,
  opts?: { deferredPreImage?: Buffer; deferredPendingPath?: string; drifted?: boolean },
): ShellCandidateOutcome {
  return {
    status: 'skipped',
    absolute,
    shown,
    suffixes: [],
    reason,
    droppedPendingRels: [],
    ...(opts?.deferredPreImage ? { deferredPreImage: opts.deferredPreImage } : {}),
    ...(opts?.deferredPendingPath ? { deferredPendingPath: opts.deferredPendingPath } : {}),
    ...(opts?.drifted ? { drifted: true } : {}),
  }
}

/** pending/ 超总量上限被丢副本的 skipped 项（路径位填 pending 目录）。 */
export function pendingPrunedSkipItem(sessionId: string, rels: string[]): { filePath: string; reason: string } {
  return { filePath: pendingDirOf(sessionId), reason: `${REASON_PENDING_PRUNED}：${rels.join('、')}` }
}

/**
 * 按 seq 升序遍历命令记录：记录级问题逐条如实上报，同一文件收集它涉及的全部命令记录候选
 * （第一条 = 最早那条记录的前镜像，纯命令快照文件只用它；跨阶段合并链会用到全部条目）。
 */
export function collectShellRestoreCandidates(input: {
  records: FileSnapshotRecord[]
  cwd?: string
  /** 返回 true 表示该文件由更早的阶段负责，不再取命令快照候选。 */
  skipFile?: (key: string) => boolean
  /** 记录级说明：未快照 / 超预算 / HEAD 移动 / mtime 只覆盖部分。 */
  note: (filePath: string, reason: string) => void
}): Map<string, ShellRestoreCandidate[]> {
  const chosen = new Map<string, ShellRestoreCandidate[]>()
  for (const record of [...input.records].sort((a, b) => a.seq - b.seq)) {
    const root = record.gitRoot ?? ''
    const shownRoot = displayPath(resolve(root || record.cwd || '.'), input.cwd)
    if (record.notSnapshotReason) {
      input.note(shownRoot, record.notSnapshotReason)
      continue
    }
    if (record.touchedOverflow) {
      input.note(shownRoot, REASON_TOUCHED_OVERFLOW)
      continue
    }
    if (record.postStatusFailed) {
      input.note(shownRoot, record.notSnapshotReason || REASON_POST_STATUS_FAILED)
      continue
    }
    if (record.headMoved) {
      // 命令自行 commit / reset 过：status 差异看不全它的改动集，如实上报但尽力还原已识别的文件。
      input.note(shownRoot, record.headMovedCandidatesOver
        // L7 候选补查超预算时覆盖不全，合进这条 HEAD 说明一起报（同一路径的说明只留第一条）。
        ? `这条命令改动了 HEAD，命令后的工作区状态无法与命令前完全对齐，可能有未还原的改动；${REASON_HEAD_MOVED_CANDIDATES_OVER(MAX_HEAD_MOVED_CANDIDATES)}`
        : '这条命令改动了 HEAD，命令后的工作区状态无法与命令前完全对齐，可能有未还原的改动')
    }
    if (record.mtimeOver) {
      // mtime 窗口扫描超预算：预算内已确认的改动照常还原，另外如实报只覆盖了部分。
      // 扫描根就是记录的 gitRoot+prefix（agentShellSnapshotRoots 生效时即该目录前缀本身）。
      input.note(displayPath(resolve(root, record.prefix ?? ''), input.cwd), mtimeOverBudgetReason(record.mtimeScanned ?? 0))
    }
    if (record.strictOver) {
      // 严格模式那次命令前扫描超预算：未跟踪文件的命令前内容根本没记录，如实说明已扫过多少项。
      input.note(displayPath(resolve(root, record.prefix ?? ''), input.cwd), strictScanOverBudgetReason(record.strictScanned ?? 0))
    }
    if (record.partial && record.mode === 'dir') {
      // 非 git 目录超预算：改成部分快照，预算内扫到的照常还原，另外如实报覆盖不全与是哪道闸先停的手。
      // 累计覆盖了多少目录、下一次从哪儿续扫，也一并写进说明，用户能据此判断还剩多少没覆盖。
      const coverage = record.dirScanResumedFrom
        ? `已覆盖 ${record.dirDirsCovered ?? 0}/${record.dirDirsTotal ?? 0} 目录，续扫起点 ${record.dirScanResumedFrom}`
        : undefined
      input.note(
        displayPath(resolve(root || record.cwd || '.'), input.cwd),
        dirPartialSnapshotNote(record.dirScanned ?? 0, record.dirScanTruncatedBy ?? 'files', coverage),
      )
    }
    for (const file of record.touched ?? []) {
      const absolute = resolve(root, file.path)
      const key = compareKey(absolute)
      if (input.skipFile?.(key)) continue
      const entries = chosen.get(key) ?? []
      // 同一条记录里同一路径只留一份，避免还原链上重复走同一步。
      if (!entries.some((entry) => entry.record.seq === record.seq)) {
        entries.push({ record, file })
        chosen.set(key, entries)
      }
    }
  }
  return chosen
}

/**
 * 还原单个命令快照候选：先过漂移校验，再按前镜像来源（dir 子树 blob / 脏前镜像 blob / preHead 版本）落盘。
 *
 * 漂移校验只用这一步自己记录的 postHash（dir 模式是内容 sha1，git 模式是 blob hash），
 * 合并链的先后由 tool_call 位置决定，不再拿跨阶段 hash 猜两段改动是否连续。
 */
export async function restoreShellFileCandidate(input: {
  sessionId: string
  candidate: ShellRestoreCandidate
  cwd?: string
  /**
   * 合并链上更晚那一步已确认磁盘仍停在窗口内的已知状态（含保守不覆回那一步的漂移校验已通过）。
   * 这一步不再单独比后镜像，直接按位置取自己的前镜像；跨阶段连续性由位置轴而不是 hash 串链负责。
   */
  assumeInWindow?: boolean
}): Promise<ShellCandidateOutcome> {
  const { record, file } = input.candidate
  const root = record.gitRoot ?? ''
  const dirMode = record.mode === 'dir'
  const absolute = resolve(root, file.path)
  const shown = displayPath(absolute, input.cwd)
  const droppedPendingRels: string[] = []
  /** 统一带上已经收集到的 pending/ 丢弃记录，别让「顺手丢掉的最旧副本」跟着原因一起丢。 */
  const skipped = (
    reason: string,
    deferred?: Buffer | { preImage?: Buffer; pendingPath?: string; drifted?: boolean },
  ): ShellCandidateOutcome => ({
    ...skippedOutcome(absolute, shown, reason, deferred === undefined
      ? undefined
      : Buffer.isBuffer(deferred)
        ? { deferredPreImage: deferred }
        : {
            ...(deferred.preImage ? { deferredPreImage: deferred.preImage } : {}),
            ...(deferred.pendingPath ? { deferredPendingPath: deferred.pendingPath } : {}),
            ...(deferred.drifted ? { drifted: true } : {}),
          }),
    droppedPendingRels,
  })

  try {
    if (file.kind === 'missing') {
      return skipped(file.reason || REASON_DIRTY_WITHOUT_BLOB)
    }

    // 漂移校验：当前内容必须还停在命令执行完的那一刻。
    // assumeInWindow = 链上更晚那一步已确认磁盘停在窗口内的已知状态，这一步不再单独比后镜像。
    const nowExists = existsSync(absolute)
    const currentBuffer = nowExists ? readFileSync(absolute) : null
    if (!input.assumeInWindow) {
      const currentHash = dirMode
        ? (currentBuffer ? createHash('sha1').update(currentBuffer).digest('hex') : null)
        : (currentBuffer ? (await hashWorktreeFiles(root, [file.path])).get(file.path) ?? null : null)
      if (currentBuffer && !dirMode && currentHash === null) {
        return skipped('git 命令超时，无法确认当前内容是否仍停在命令执行完的状态', { drifted: true })
      }
      if (file.postHash && currentHash !== null && currentHash !== file.postHash) {
        return skipped('该次命令之后文件又被修改过', { drifted: true })
      }
      if (!file.postExists && currentHash !== null && currentHash !== undefined && !dirMode) {
        return skipped('该次命令之后文件又被新建', { drifted: true })
      }
      if (!file.postExists && nowExists && dirMode) {
        return skipped('该次命令之后文件又被新建', { drifted: true })
      }
    }
    const rebuildFromPreImage = !file.postExists && !nowExists && file.kind !== 'new'
    if (!file.postExists && !nowExists && file.kind === 'new') {
      // 命令新建又自己删掉，没有需要还原的东西。
      return noopOutcome(absolute, shown)
    }
    // git 模式下被命令删掉的文件同样重建（前镜像 blob 优先，否则 <preHead>:<rel>），与 dir 模式对齐。
    const rebuildSuffix = !dirMode && rebuildFromPreImage ? DELETED_REBUILT_SUFFIX : ''

    if (file.kind === 'new') {
      if (!nowExists) return noopOutcome(absolute, shown)
      rmSyncWithRetry(absolute, { force: true })
      return { status: 'restored', absolute, shown, suffixes: [], droppedPendingRels, before: currentBuffer, after: null }
    }

    if (file.kind === 'pre-blob') {
      const content = readBlob(input.sessionId, file.blob)
      if (!content) {
        return skipped('命令执行前的快照内容已缺失')
      }
      // git 模式下 pre-blob 就是「命令执行前该文件已在改动状态」的内容：默认不自动覆回，
      // 只把前镜像另存到 pending/ 让用户自己取回；settings.agentRewindRestoreDirty=true 才覆回。
      // 严格模式判定的未跟踪文件（strictUntracked）没有 HEAD 参照物，覆回不会丢任何已知版本，因此照常覆回。
      if (!dirMode && !file.strictUntracked) {
        const saved = savePendingPreImage(input.sessionId, { rel: file.path, absolute, content })
        for (const dropped of saved.dropped) droppedPendingRels.push(dropped.rel)
        if (!restoreDirtyEnabled()) {
          return skipped(
            saved.savedPath ? `${REASON_DIRTY_DEFERRED}${saved.savedPath}` : REASON_PENDING_WRITE_FAILED,
            { preImage: content, ...(saved.savedPath ? { pendingPath: saved.savedPath } : {}) },
          )
        }
      }
      const parent = dirname(absolute)
      if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
      writeFileSync(absolute, content)
      return {
        status: 'restored',
        absolute,
        shown,
        suffixes: [`${dirMode || file.strictUntracked ? '' : DIRTY_RESTORED_SUFFIX}${rebuildSuffix}`],
        droppedPendingRels,
        before: currentBuffer,
        after: content,
      }
    }

    // kind === 'head'：前镜像就是 preHead 版本，取回后还要过行尾/BOM 一致性这道闸。
    if (!record.head) {
      return skipped('该仓库没有可用 HEAD，无法还原命令执行前的内容')
    }
    const headResult = await runGit(['show', `${record.head}:${file.path}`], root, GIT_DEFAULT_TIMEOUT_MS)
    if (!headResult.ok) {
      return skipped(`git show 取 HEAD 版本失败（${headResult.reason === REASON_GIT_TIMEOUT ? 'git 命令超时' : '该文件在该提交里不存在或不可读'}）`)
    }
    const built = await buildHeadRestoreContent(root, file.path, headResult.raw, currentBuffer)
    if (built.skip) {
      return skipped(built.skip)
    }
    const content = built.content!
    const parent = dirname(absolute)
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
    writeFileSync(absolute, content)
    return {
      status: 'restored',
      absolute,
      shown,
      suffixes: [`${labelHeadRestore('', built)}${rebuildSuffix}`],
      droppedPendingRels,
      before: currentBuffer,
      after: content,
    }
  } catch (error) {
    return skipped(error instanceof Error ? error.message : String(error))
  }
}

/**
 * 还原命令快照覆盖的文件。
 *
 * 同一文件被多条命令碰过时，只按最早那条记录还原（等于撤销边界之后全部命令）。
 * 覆回前做漂移校验：当前内容 hash 必须还停在命令执行完的那一刻，否则跳过并上报。
 */
export async function restoreShellSnapshots(
  input: RestoreShellSnapshotsInput,
): Promise<RestoreShellSnapshotsResult> {
  const filesChanged: string[] = []
  const skipped: Array<{ filePath: string; reason: string }> = []
  const restored: Array<{ absolute: string; before: Buffer | null; after: Buffer | null }> = []
  /** pending/ 超总量上限被丢掉的前镜像，统一在最后合并成一条 skipped 说明。 */
  const prunedPendingRels: string[] = []
  const skip = (filePath: string, reason: string): void => {
    if (!skipped.some((item) => item.filePath === filePath)) skipped.push({ filePath, reason })
  }

  const chosen = collectShellRestoreCandidates({
    records: input.records,
    cwd: input.cwd,
    skipFile: (key) => input.handledPaths.has(key),
    note: skip,
  })

  for (const [, entries] of chosen) {
    // 纯命令快照文件只按最早那条命令记录还原一次（更晚那条的前镜像是中间状态，还原它没有意义）。
    const outcome = withPendingRels(
      await restoreShellFileCandidate({ sessionId: input.sessionId, candidate: entries[0]!, cwd: input.cwd }),
      prunedPendingRels,
    )
    if (outcome.status === 'restored') {
      pushUnique(filesChanged, `${outcome.shown}${outcome.suffixes.join('')}`)
      restored.push({ absolute: outcome.absolute, before: outcome.before ?? null, after: outcome.after ?? null })
    } else if (outcome.status === 'skipped') {
      skip(outcome.shown, outcome.reason ?? '命令快照无法还原该文件')
    }
  }

  if (prunedPendingRels.length > 0) {
    // pending/ 超总量上限丢的最旧副本：路径位填 pending 目录，原因里逐个列出被丢的文件。
    const item = pendingPrunedSkipItem(input.sessionId, prunedPendingRels)
    skip(item.filePath, item.reason)
  }

  return { filesChanged, skipped, restored }
}

/** 把候选返回的 pending/ 丢弃记录并入调用方的汇总列表。 */
function withPendingRels(outcome: ShellCandidateOutcome, sink: string[]): ShellCandidateOutcome {
  for (const rel of outcome.droppedPendingRels) sink.push(rel)
  return outcome
}

/**
 * 取某个命令快照候选认定的前镜像内容（blob / preHead 版本），取不到返回 null。
 * 上层在「保守不覆回」时用它把窗口内更早几步的前镜像也另存进 pending/，让文件停在已知状态却有可取回路径。
 */
export async function readShellPreImageContent(
  sessionId: string,
  record: FileSnapshotRecord,
  file: ShellTouchedFile,
): Promise<Buffer | null> {
  try {
    if (file.kind === 'pre-blob') return readBlob(sessionId, file.blob)
    if (file.kind !== 'head' || !record.head) return null
    const result = await runGit(['show', `${record.head}:${file.path}`], record.gitRoot ?? '', GIT_DEFAULT_TIMEOUT_MS)
    return result.ok ? result.raw : null
  } catch (error) {
    console.warn(`[命令快照] 取前镜像内容失败 (${file.path}):`, error)
    return null
  }
}

/** 把一份前镜像另存到 pending/（保守不覆回时的可取回路径），供上层合并链复用。 */
export function stashPendingPreImage(
  sessionId: string,
  args: { rel: string; absolute: string; content: Buffer },
): { savedPath: string | null; dropped: PendingPreImageRef[] } {
  return savePendingPreImage(sessionId, args)
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value)
}
