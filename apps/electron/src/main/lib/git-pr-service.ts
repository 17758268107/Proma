/**
 * 会话 PR 状态追踪（v0.22.28）
 *
 * 侧栏需要显示当前会话仓库的 PR 与分支状态。开源版不接 GitHub 私有后端：
 * 通过本机已登录的 `gh` CLI 查询（用户自带凭据，BYOK）。gh 不可用或未授权时
 * 返回 null，UI 不显示徽标，绝不报错。
 *
 * 结果按 (仓库, 分支) 缓存 60s，避免侧栏每轮渲染都触发子进程。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { BranchPullRequestStatus } from '@proma/shared'

const execFileAsync = promisify(execFile)

/** PR 状态查询缓存时间（毫秒） */
export const PR_STATUS_TTL_MS = 60_000

/** gh 子进程超时（毫秒）；慢网络下也不让侧栏卡住 */
const GH_TIMEOUT_MS = 8_000

export type { BranchPullRequestStatus }

interface GhPrListItem {
  number?: unknown
  title?: unknown
  state?: unknown
  url?: unknown
  isDraft?: unknown
  headRefName?: unknown
}

/**
 * 解析 `gh pr list --json ...` 的 stdout。
 * 容错：非法 JSON、字段缺失、重复项都安全降级；同分支多条时取最新（编号最大）。
 */
export function parsePrListOutput(stdout: string, branch: string): BranchPullRequestStatus | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null

  let best: BranchPullRequestStatus | null = null
  for (const item of parsed as GhPrListItem[]) {
    if (!item || typeof item !== 'object') continue
    const number = typeof item.number === 'number' ? item.number : Number(item.number)
    if (!Number.isFinite(number) || number <= 0) continue
    const headRefName = typeof item.headRefName === 'string' ? item.headRefName : ''
    // gh 已按 --head 过滤，这里再校验一次，避免版本差异导致串分支。
    if (headRefName && headRefName !== branch) continue
    const status: BranchPullRequestStatus = {
      number,
      title: typeof item.title === 'string' ? item.title : `PR #${number}`,
      state: typeof item.state === 'string' ? item.state.toLowerCase() : 'open',
      url: typeof item.url === 'string' ? item.url : '',
      isDraft: item.isDraft === true,
      headRefName: headRefName || branch,
    }
    if (!best || status.number > best.number) best = status
  }
  return best
}

interface CacheEntry {
  value: BranchPullRequestStatus | null
  expiresAt: number
}

const statusCache = new Map<string, CacheEntry>()
let ghAvailability: Promise<boolean> | null = null

async function isGhAvailable(): Promise<boolean> {
  if (!ghAvailability) {
    ghAvailability = (async (): Promise<boolean> => {
      try {
        const { stdout } = await execFileAsync('gh', ['--version'], { timeout: 5_000 })
        return stdout.trim().length > 0
      } catch {
        return false
      }
    })()
  }
  return ghAvailability
}

/** 分离式 HEAD（未检出分支）时返回空串，调用方按「无分支」处理。 */
export async function resolveCurrentBranch(repoPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoPath,
      timeout: 5_000,
    })
    const branch = stdout.trim()
    return branch && branch !== 'HEAD' ? branch : ''
  } catch {
    return ''
  }
}

/**
 * 查询某分支在指定仓库的 PR 状态。
 * 返回 null 的情况：gh 不可用、未登录、该分支没有 PR、网络失败、超时。
 */
export async function getBranchPullRequestStatus(
  repoPath: string,
  branch: string,
): Promise<BranchPullRequestStatus | null> {
  const trimmedBranch = branch.trim()
  const trimmedRepo = repoPath.trim()
  if (!trimmedRepo || !trimmedBranch) return null
  if (!(await isGhAvailable())) return null

  const cacheKey = `${normalizeKey(trimmedRepo)}\u0000${trimmedBranch}`
  const cached = statusCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.value

  let stdout = ''
  try {
    const result = await execFileAsync(
      'gh',
      [
        'pr', 'list',
        '--head', trimmedBranch,
        '--state', 'all',
        '--limit', '20',
        '--json', 'number,title,state,url,isDraft,headRefName',
      ],
      { cwd: trimmedRepo, timeout: GH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
    )
    stdout = result.stdout
  } catch (error) {
    // 未登录、仓库无远程、网络失败都按「无 PR 信息」处理。
    console.debug('[PR 状态] gh 查询失败:', error instanceof Error ? error.message : error)
    const fallback: CacheEntry = { value: null, expiresAt: Date.now() + PR_STATUS_TTL_MS }
    statusCache.set(cacheKey, fallback)
    return null
  }

  const value = parsePrListOutput(stdout, trimmedBranch)
  statusCache.set(cacheKey, { value, expiresAt: Date.now() + PR_STATUS_TTL_MS })
  // 简单容量控制：超过 200 条时清掉最早过期的部分。
  if (statusCache.size > 200) {
    const now = Date.now()
    for (const [key, entry] of statusCache) {
      if (entry.expiresAt <= now) statusCache.delete(key)
    }
  }
  return value
}

function normalizeKey(repoPath: string): string {
  return repoPath.replace(/[\\/]+$/, '').toLowerCase()
}

/** 测试辅助：清空缓存与 gh 可用性探测结果。 */
export function resetPrStatusCacheForTest(): void {
  statusCache.clear()
  ghAvailability = null
}
