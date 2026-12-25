// 高频变动目录：跳过依赖、缓存和构建中间物，防止产生 IPC 事件风暴。
const HIGH_NOISE_SEGMENTS = new Set([
  'node_modules', '.next', '.nuxt', '.git', 'dist', 'build',
  '.cache', '__pycache__', '.turbo', '.parcel-cache', '.svelte-kit',
  '.venv', 'venv', '.tox', '.nox', '__pypackages__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.hypothesis',
  '.gradle',
])

const GIT_DIFF_STATE_FILES = new Set([
  'HEAD', 'ORIG_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'index',
])

export function isHighNoisePath(normalizedPath: string): boolean {
  return normalizedPath.split('/').some((seg) => HIGH_NOISE_SEGMENTS.has(seg))
}

/** fs.watch 在部分平台/事件上可能返回 Buffer 或 null。未知路径不触发刷新，避免绕过噪声过滤。 */
export function normalizeWatchFilename(filename: string | Buffer | null): string | null {
  if (typeof filename === 'string') return filename.replace(/\\/g, '/')
  if (Buffer.isBuffer(filename)) return filename.toString('utf8').replace(/\\/g, '/')
  return null
}

/**
 * 只有直接影响 `git diff HEAD` 结果的 Git 元数据才触发刷新。
 * 远端 fetch 产生的 FETCH_HEAD、refs/remotes 与 objects 均不在范围内，避免重现刷新循环。
 */
export function isGitDiffStatePath(normalizedPath: string): boolean {
  const segments = normalizedPath.split('/').filter(Boolean)
  const gitIndex = segments.lastIndexOf('.git')
  if (gitIndex < 0) return false
  const gitRelativePath = segments.slice(gitIndex + 1)
  return gitRelativePath.length === 1 && GIT_DIFF_STATE_FILES.has(gitRelativePath[0]!)
}

export function shouldNotifyForWatchFilename(filename: string | Buffer | null): boolean {
  const normalizedFilename = normalizeWatchFilename(filename)
  return normalizedFilename !== null && (!isHighNoisePath(normalizedFilename) || isGitDiffStatePath(normalizedFilename))
}

/** 输入相对 agent-workspaces 根目录；仅工作区顶层能力目录触发能力通知。 */
export function classifyWorkspaceWatchFilename(filename: string | Buffer | null): 'capabilities' | 'files' | null {
  const normalized = normalizeWatchFilename(filename)
  if (!normalized || !shouldNotifyForWatchFilename(normalized)) return null
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 2 && parts[1] === 'config.json') return null
  if ((parts.length === 2 && parts[1] === 'mcp.json')
    || parts[1] === 'skills' || parts[1] === 'skills-inactive') return 'capabilities'
  return 'files'
}

// ===== 目录观察黑名单（v0.23.x / v0.23.34 性能） =====

/** POSIX 下的网络/可移除卷挂载点：WSL 的 /mnt/*、Linux 的 /media/*、macOS 的 /Volumes/*。 */
const NETWORK_MOUNT_PREFIXES: readonly string[] = ['/mnt/', '/media/', '/run/media/', '/Volumes/']

/** 统一为正斜杠并去掉结尾分隔符，便于前缀比较。 */
function normalizePathForMatch(path: string): string {
  const withForward = path.replace(/\\/g, '/')
  if (withForward.length > 1 && withForward.endsWith('/')) return withForward.slice(0, -1)
  return withForward
}

function isSameOrInside(child: string, parent: string, caseInsensitive: boolean): boolean {
  const normalizedChild = caseInsensitive ? child.toLowerCase() : child
  const normalizedParent = caseInsensitive ? parent.toLowerCase() : parent
  return normalizedChild === normalizedParent || normalizedChild.startsWith(`${normalizedParent}/`)
}

export interface NetworkPathCheckOptions {
  /** 平台判定；默认取当前 process.platform。 */
  platform?: NodeJS.Platform
  /** 用户显式登记的网络根（映射盘、NAS 挂载点等）。 */
  networkRoots?: Iterable<string>
}

/**
 * 路径是否位于网络盘/NAS。
 *
 * Windows 只认 UNC（`\\server\share`、`\\?\UNC\server\share`）与显式登记的网络根：
 * 映射盘符（`Z:\`）本身无法从路径判断，必须由 networkRoots 提供。
 */
export function isNetworkSharePath(path: string, options: NetworkPathCheckOptions = {}): boolean {
  if (!path) return false
  const platform = options.platform ?? process.platform
  const normalized = normalizePathForMatch(path)
  const caseInsensitive = platform === 'win32'

  if (platform === 'win32' && /^\/\/(?:\?\/)?[^/]/.test(normalized)) return true

  for (const root of options.networkRoots ?? []) {
    if (!root) continue
    if (isSameOrInside(normalized, normalizePathForMatch(root), caseInsensitive)) return true
  }

  if (caseInsensitive) return false
  return NETWORK_MOUNT_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

export interface ShouldSkipWatchedPathOptions extends NetworkPathCheckOptions {
  /** 归档项目/会话的目录：命中即跳过观察。 */
  archivedRoots?: Iterable<string>
  /** 是否隔离网络盘/NAS（默认开启）。 */
  isolateNetworkDrives?: boolean
}

/**
 * 目录观察器黑名单判定：已归档项目与网络盘/NAS 目录不参与本地索引与观察。
 *
 * 归档代表用户已不再活跃跟进，网络卷的递归 watch 与逐层 stat 又会显著拖慢
 * 主进程；两者都直接跳过，避免拖慢首屏与日常交互。
 */
export function shouldSkipWatchedPath(path: string, options: ShouldSkipWatchedPathOptions = {}): boolean {
  if (!path) return false
  if (options.isolateNetworkDrives !== false && isNetworkSharePath(path, options)) return true

  const platform = options.platform ?? process.platform
  const normalized = normalizePathForMatch(path)
  for (const root of options.archivedRoots ?? []) {
    if (!root) continue
    if (isSameOrInside(normalized, normalizePathForMatch(root), platform === 'win32')) return true
  }
  return false
}

/**
 * 判断工作区监听事件是否落在已归档会话的私有目录（`{slug}/{sessionId}/...`）。
 *
 * 归档会话的产物仍在 `agent-workspaces` 根下，无法从递归监听里摘除；
 * 这里按路径第二段命中归档会话 ID 时跳过事件处理，避免无谓的 IPC 风暴。
 */
export function isArchivedSessionWorkspacePath(
  normalizedPath: string,
  archivedSessionIds: ReadonlySet<string>,
): boolean {
  if (archivedSessionIds.size === 0) return false
  const segments = normalizedPath.split('/').filter(Boolean)
  return segments.length >= 2 && archivedSessionIds.has(segments[1]!)
}
