/**
 * 企业 Skills 服务（本地共享目录形式的团队共享库）
 *
 * 开源版没有云端团队 Skills 库，这里用「共享目录」做等价物：
 * - 源目录来自 `AppSettings.enterpriseSkillsDirs`（用户显式授权的绝对路径）；
 * - 每个一级子目录 = 一个 skill 包，必须含 SKILL.md；
 * - 渲染进程只能通过包 ID（= 包目录绝对路径）访问，主进程用白名单校验
 *   「该包的父目录必须是某个已授权源目录」，越界路径一律拒绝；
 * - 安装前用体积上限、SemVer 版本与内容指纹三重闸门，本地被改过的包
 *   绝不静默覆盖。
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  compareSkillVersions,
  getConfigDir,
  getDefaultSkillsDir,
  getWorkspaceSkillsDir,
  parseSkillVersion,
} from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import { renameIfDestinationAbsentWithRetry, renameWithRetry, rmSyncWithRetry } from './fs-retry'
import { getSettings } from './settings-service'
import { normalizeEnterpriseSkillsDirs } from '../../types'
import {
  ENTERPRISE_SKILL_SIZE_LIMIT_BYTES,
  type EnterpriseSkillInstallInput,
  type EnterpriseSkillInstallResult,
  type EnterpriseSkillInstallTarget,
  type EnterpriseSkillPreview,
  type EnterpriseSkillPreviewFile,
  type EnterpriseSkillStatus,
  type EnterpriseSkillSummary,
} from '../../types'

/** 扫描/复制时永远跳过的目录基名，避免 .git 0444 文件、node_modules 爆炸 */
const SKILL_IGNORED_NAMES = new Set([
  '.git',
  '.DS_Store',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.cache',
  '.turbo',
  '__pycache__',
])

/** 可文本预览的扩展名白名单，白名单外一律按二进制处理（不读取内容） */
const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.csv', '.tsv', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs',
  '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.sh', '.bash', '.zsh', '.ps1',
  '.bat', '.cmd', '.css', '.scss', '.html', '.xml', '.svg', '.sql', '.env', '.gitignore',
])

/** 文件清单遍历深度上限 */
const PREVIEW_MAX_DEPTH = 6
/** 文件清单条目上限 */
const PREVIEW_MAX_ENTRIES = 200
/** SKILL.md 预览字符上限 */
const PREVIEW_SKILL_MD_MAX_CHARS = 200_000
/** 指纹/清单遍历的条目上限，防止异常巨大的共享包把主进程拖死 */
const SCAN_MAX_ENTRIES = 5_000

/** 企业 Skills 安装记录（~/.proma/enterprise-skills.json） */
interface EnterpriseSkillRecord {
  /** 来源共享目录 */
  sourceDir: string
  /** 安装时的来源版本 */
  sourceVersion: string
  /** 安装时的来源内容指纹 */
  sourceFingerprint: string
  /** 安装落地后的本地内容指纹（判断本地是否被改过的基准） */
  localFingerprint: string
  /** 安装时间 */
  installedAt: number
}

/** 安装记录表，key = `${target}\0${dirName}` */
type EnterpriseSkillState = Record<string, EnterpriseSkillRecord>

/** 包扫描结果 */
interface PackageScan {
  /** 体积合计（字节） */
  sizeBytes: number
  /** 指纹条目：相对路径 + 内容摘要；清单被截断时为空数组 */
  entries: Array<{ relativePath: string; digest: string }>
  /** 文件条目（预览用） */
  files: EnterpriseSkillPreviewFile[]
  /** 是否因深度/条目上限被截断 */
  truncated: boolean
}

// ===== 纯函数（便于单测，不触碰文件系统）=====

/** 是否为可比较的三段数字 SemVer */
export function isSemverVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test((version ?? '').trim())
}

/** 体积是否超限 */
export function isTooBig(sizeBytes: number): boolean {
  return sizeBytes > ENTERPRISE_SKILL_SIZE_LIMIT_BYTES
}

/**
 * 内容指纹：按相对路径排序后拼接「路径 + 内容摘要」再取 sha256。
 * 与目录遍历顺序、文件系统大小写无关，只与包内容有关。
 */
export function computeSkillFingerprint(entries: Array<{ relativePath: string; digest: string }>): string {
  const joined = [...entries]
    .sort((a, b) => (a.relativePath === b.relativePath ? 0 : a.relativePath < b.relativePath ? -1 : 1))
    .map((entry) => `${entry.relativePath}\u0000${entry.digest}`)
    .join('\n')
  return createHash('sha256').update(joined).digest('hex')
}

/** 安装决策 */
export type EnterpriseInstallDecision = 'overwrite' | 'upToDate' | 'localModified'

/**
 * 覆盖安装决策：
 * - 来源版本不高于本地 → upToDate（无意义覆盖）
 * - 来源版本更高但指纹不一致（本地被改过 / 本地目录不是企业库装的）→ localModified，拒绝覆盖
 * - 其余 → overwrite
 *
 * @param fingerprintEqual 本地当前指纹与「安装时记录的指纹」是否一致
 */
export function decideInstall(input: {
  sourceVersion: string
  localVersion: string
  fingerprintEqual: boolean
}): EnterpriseInstallDecision {
  if (compareSkillVersions(input.sourceVersion, input.localVersion) <= 0) return 'upToDate'
  return input.fingerprintEqual ? 'overwrite' : 'localModified'
}

/**
 * 白名单校验（安全底线）：包 ID 必须落在某个已授权源目录的**一级子目录**。
 *
 * 渲染进程只能传回列表里拿到的 id，任何越界路径（../、绝对路径指向别处、
 * 二级子目录）都在这里被挡掉。
 *
 * @returns 解析后的包目录绝对路径
 * @throws 越界或参数非法
 */
export function resolveAllowedPackagePath(id: string, allowedDirs: string[]): string {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error('缺少 skill 包标识')
  }
  const pkgDir = resolve(id)
  const parent = dirname(pkgDir)
  const authorized = allowedDirs.some((dir) => parent === resolve(dir))
  if (!authorized) {
    throw new Error('该 skill 包不在已授权的企业共享目录内，已拒绝访问')
  }
  return pkgDir
}

// ===== 源目录与状态文件 =====

/** 当前可用的企业 Skills 源目录（已存在且是目录） */
export function listEnterpriseSourceDirs(): string[] {
  const dirs = normalizeEnterpriseSkillsDirs(getSettings().enterpriseSkillsDirs)
  return dirs.filter((dir) => {
    try {
      return existsSync(dir) && statSync(dir).isDirectory()
    } catch {
      return false
    }
  })
}

/** 企业 Skills 安装记录路径（~/.proma/enterprise-skills.json） */
export function getEnterpriseSkillsStatePath(): string {
  return join(getConfigDir(), 'enterprise-skills.json')
}

/**
 * 覆盖安装前的备份目录（~/.proma/enterprise-skill-backups/）。
 * 放在配置目录下而不是 skills/ 里，避免被 Skills 扫描当成额外条目。
 */
export function getEnterpriseSkillBackupsDir(): string {
  const dir = join(getConfigDir(), 'enterprise-skill-backups')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function readEnterpriseSkillsState(): EnterpriseSkillState {
  const data = readJsonFileSafe<EnterpriseSkillState>(getEnterpriseSkillsStatePath())
  if (!data || typeof data !== 'object') return {}
  return data
}

function writeEnterpriseSkillsState(state: EnterpriseSkillState): void {
  writeJsonFileAtomic(getEnterpriseSkillsStatePath(), state, true)
}

function stateKey(target: EnterpriseSkillInstallTarget, dirName: string): string {
  return `${target}\u0000${dirName}`
}

// ===== 包扫描 =====

function enterpriseCopyFilter(src: string): boolean {
  return !SKILL_IGNORED_NAMES.has(basename(src))
}

function isTextFile(relativePath: string): boolean {
  const name = basename(relativePath).toLowerCase()
  // 无扩展名的点开头文件（如 .gitignore）按文本处理
  if (name.startsWith('.') && !name.slice(1).includes('.')) return true
  const dotIdx = name.lastIndexOf('.')
  if (dotIdx <= 0) return false
  return TEXT_EXTENSIONS.has(name.slice(dotIdx))
}

/**
 * 递归扫描一个包目录：体积合计 + 文件清单 + 内容摘要。
 * 超过 SCAN_MAX_ENTRIES 即停止并标记 truncated（此时 entries 为空，指纹不可用）。
 */
function scanPackage(pkgDir: string, withDigest: boolean): PackageScan {
  const files: EnterpriseSkillPreviewFile[] = []
  const entries: Array<{ relativePath: string; digest: string }> = []
  let sizeBytes = 0
  let visited = 0
  let truncated = false

  const walk = (dir: string, depth: number): boolean => {
    let dirents
    try {
      dirents = readdirSync(dir, { withFileTypes: true })
    } catch {
      // 单个子目录不可读不影响整体判定，但结果不再可信
      truncated = true
      return false
    }
    for (const dirent of dirents) {
      if (SKILL_IGNORED_NAMES.has(dirent.name)) continue
      const full = join(dir, dirent.name)
      if (dirent.isDirectory()) {
        if (depth >= PREVIEW_MAX_DEPTH) {
          truncated = true
          continue
        }
        if (!walk(full, depth + 1)) return false
        continue
      }
      if (!dirent.isFile()) continue
      visited += 1
      if (visited > SCAN_MAX_ENTRIES) {
        truncated = true
        return false
      }
      let size = 0
      try {
        size = statSync(full).size
      } catch {
        truncated = true
        continue
      }
      sizeBytes += size
      const rel = relative(pkgDir, full).split(/[\\/]/).join('/')
      if (files.length < PREVIEW_MAX_ENTRIES) {
        files.push({ relativePath: rel, size, isText: isTextFile(rel) })
      } else {
        truncated = true
      }
      if (withDigest) {
        try {
          entries.push({ relativePath: rel, digest: createHash('sha256').update(readFileSync(full)).digest('hex') })
        } catch {
          truncated = true
        }
      }
    }
    return true
  }

  const complete = walk(pkgDir, 0)
  return {
    sizeBytes,
    entries: complete && !truncated ? entries : [],
    files,
    truncated,
  }
}

/** 包目录内容指纹；无法可靠计算（被截断/读取失败）时返回 null */
function fingerprintPackage(pkgDir: string): string | null {
  const scan = scanPackage(pkgDir, true)
  if (scan.truncated || scan.entries.length === 0) return null
  return computeSkillFingerprint(scan.entries)
}

// ===== frontmatter 最小解析 =====

/**
 * 读取 SKILL.md frontmatter 里的原始 version 字符串；没写就返回空串。
 *
 * 刻意不复用 `config-paths.ts parseSkillVersion()`：它会把缺失版本兜底成 `0.0.0`，
 * 而企业源必须显式声明 semver 版本，兜底值会让「没写版本」的包被误判成合法可安装。
 */
export function readRawFrontmatterVersion(skillMdPath: string): string {
  let raw: string
  try {
    raw = readFileSync(skillMdPath, 'utf-8')
  } catch {
    return ''
  }
  const normalized = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const frontmatter = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
  if (!frontmatter) return ''
  const line = frontmatter.match(/^\s*version\s*:\s*(.*)$/m)?.[1]
  if (!line) return ''
  return line.trim().replace(/^["']|["']$/g, '').trim()
}

/**
 * 从 SKILL.md frontmatter 取 name / description（version 由 parseSkillVersion 负责）。
 * 只支持 `key: value` 与 `key: |` / `key: >` 折叠块，够用于展示。
 */
function parseSkillDisplayFields(content: string): { name?: string; description?: string } {
  let text = content
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const fmMatch = text.match(/^---\s*\n([\s\S]*?)\n---/)
  if (!fmMatch?.[1]) return {}

  const values: Record<string, string> = {}
  let currentKey = ''
  let folded = false
  for (const line of fmMatch[1].split('\n')) {
    const indented = /^\s/.test(line)
    if (!indented) {
      const colonIdx = line.indexOf(':')
      if (colonIdx === -1) { currentKey = ''; continue }
      const key = line.slice(0, colonIdx).trim()
      const raw = line.slice(colonIdx + 1).trim()
      if (key !== 'name' && key !== 'description') { currentKey = ''; continue }
      if (raw === '|' || raw === '>') {
        currentKey = key
        folded = raw === '>'
        values[key] = ''
        continue
      }
      currentKey = key
      folded = false
      values[key] = raw.replace(/^["']|["']$/g, '')
    } else if (currentKey) {
      const piece = line.trim()
      if (!piece) continue
      const sep = folded ? ' ' : '\n'
      values[currentKey] = values[currentKey] ? `${values[currentKey]}${sep}${piece}` : piece
    }
  }

  const name = values.name?.trim()
  const description = values.description?.trim()
  return {
    name: name && name.length > 0 ? name : undefined,
    description: description && description.length > 0 ? description : undefined,
  }
}

// ===== 列表 =====

/** 当前项目 skills 目录；slug 缺失或非法时 null */
function resolveProjectSkillsDir(workspaceSlug?: string): string | null {
  const slug = workspaceSlug?.trim()
  if (!slug) return null
  // 只接受合法 slug，避免 ../ 之类拼进路径
  if (!/^[A-Za-z0-9._-]+$/.test(slug)) return null
  return getWorkspaceSkillsDir(slug)
}

/**
 * 解析工作区 slug：优先用渲染进程传来的 slug，其次按项目根路径反查。
 * 反查放在函数内动态 import，避免测试环境加载整个工作区管理器模块图。
 */
async function resolveWorkspaceSlug(workspaceSlug?: string, projectPath?: string): Promise<string | null> {
  const slug = workspaceSlug?.trim()
  if (slug) return /^[A-Za-z0-9._-]+$/.test(slug) ? slug : null
  const project = projectPath?.trim()
  if (!project) return null
  try {
    const { listAgentWorkspaces } = await import('./agent-workspace-manager')
    const target = resolve(project)
    const matched = listAgentWorkspaces().find((workspace) => workspace.projectRootPath && resolve(workspace.projectRootPath) === target)
    return matched?.slug ?? null
  } catch (error) {
    console.warn('[企业 Skills] 按项目路径反查工作区失败:', error)
    return null
  }
}

/**
 * 列出所有共享目录中的 skill 包。
 *
 * @param workspaceSlug 当前项目 slug，用于判定安装状态（缺省一律 notInstalled）
 */
export async function listEnterpriseSkills(workspaceSlug?: string): Promise<EnterpriseSkillSummary[]> {
  const sourceDirs = listEnterpriseSourceDirs()
  if (sourceDirs.length === 0) return []

  const projectSkillsDir = workspaceSlug ? resolveProjectSkillsDir(workspaceSlug) : null
  const state = readEnterpriseSkillsState()
  const items: EnterpriseSkillSummary[] = []

  for (const sourceDir of sourceDirs) {
    let dirents
    try {
      dirents = readdirSync(sourceDir, { withFileTypes: true })
    } catch (error) {
      console.warn(`[企业 Skills] 读取共享目录失败: ${sourceDir}`, error)
      continue
    }

    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue
      if (SKILL_IGNORED_NAMES.has(dirent.name)) continue
      const pkgDir = join(sourceDir, dirent.name)
      const skillMdPath = join(pkgDir, 'SKILL.md')
      // 没有 SKILL.md 的一级子目录不是 skill 包，直接跳过，避免把共享盘里的杂项列出来
      if (!existsSync(skillMdPath)) continue

      const id = resolve(pkgDir)
      let invalid = false
      let invalidReason: string | undefined
      let name = dirent.name
      let description = ''

      try {
        const fields = parseSkillDisplayFields(readFileSync(skillMdPath, 'utf-8'))
        name = fields.name ?? dirent.name
        description = fields.description ?? ''
      } catch (error) {
        invalid = true
        invalidReason = error instanceof Error ? error.message : 'SKILL.md 读取失败'
      }

      const version = readRawFrontmatterVersion(skillMdPath)
      const versionValid = isSemverVersion(version)
      if (!invalid && !versionValid) {
        invalid = true
        invalidReason = `SKILL.md 的 version "${version}" 不是 x.y.z 数字版本，无法做更新判定`
      }

      const scan = scanPackage(pkgDir, false)
      const tooBig = isTooBig(scan.sizeBytes)
      let mtimeMs = 0
      try {
        mtimeMs = statSync(pkgDir).mtimeMs
      } catch {
        // 时间戳仅用于展示
      }

      const localDir = projectSkillsDir ? join(projectSkillsDir, dirent.name) : null
      const localVersion = localDir && existsSync(localDir) ? parseSkillVersion(localDir) : undefined
      let status: EnterpriseSkillStatus
      if (invalid) status = 'invalid'
      else if (tooBig) status = 'tooBig'
      else status = judgeInstallStatus({ sourceVersion: version, localDir, localVersion, state })

      items.push({
        id,
        dirName: dirent.name,
        name,
        description,
        version,
        versionValid,
        sizeBytes: scan.sizeBytes,
        mtimeMs,
        sourceDir,
        tooBig,
        invalid,
        invalidReason,
        status,
        localVersion,
      })
    }
  }

  items.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
  return items
}

/** 相对当前项目安装位判定状态：版本不高于本地=upToDate；更高时按安装指纹区分可更新/本地已改 */
function judgeInstallStatus(input: {
  sourceVersion: string
  localDir: string | null
  localVersion: string | undefined
  state: EnterpriseSkillState
}): EnterpriseSkillStatus {
  const { sourceVersion, localDir, localVersion, state } = input
  if (!localDir || !localVersion) return 'notInstalled'
  if (compareSkillVersions(sourceVersion, localVersion) <= 0) return 'upToDate'

  const record = state[stateKey('project', basename(localDir))]
  if (!record) return 'localModified'
  const localFingerprint = fingerprintPackage(localDir)
  if (!localFingerprint) return 'localModified'
  return localFingerprint === record.localFingerprint ? 'updatable' : 'localModified'
}

// ===== 预览 =====

/** 只读预览一个企业 skill 包（不返回二进制内容） */
export function previewEnterpriseSkill(id: string): EnterpriseSkillPreview {
  const pkgDir = resolveAllowedPackagePath(id, listEnterpriseSourceDirs())
  const skillMdPath = join(pkgDir, 'SKILL.md')
  if (!existsSync(skillMdPath)) {
    throw new Error(`该 skill 包缺少 SKILL.md: ${basename(pkgDir)}`)
  }

  let skillMd = readFileSync(skillMdPath, 'utf-8')
  if (skillMd.length > PREVIEW_SKILL_MD_MAX_CHARS) {
    skillMd = `${skillMd.slice(0, PREVIEW_SKILL_MD_MAX_CHARS)}\n\n…（SKILL.md 过长，已截断）`
  }
  const scan = scanPackage(pkgDir, false)
  return { id: resolve(pkgDir), skillMd, files: scan.files, truncated: scan.truncated }
}

// ===== 安装 =====

/**
 * 安装企业 skill 包。
 *
 * 闸门顺序：白名单路径 → SKILL.md 存在 → 体积上限 → 目标可解析 →
 * 版本比较 → 本地内容指纹（本地被改过一律拒绝覆盖）。
 * 覆盖安装走「临时目录 → 原目录改名备份 → 临时目录改名到位 → 失败回滚」。
 */
export async function installEnterpriseSkill(input: EnterpriseSkillInstallInput): Promise<EnterpriseSkillInstallResult> {
  let pkgDir: string
  try {
    pkgDir = resolveAllowedPackagePath(input.id, listEnterpriseSourceDirs())
  } catch (error) {
    return { status: 'rejected', reason: error instanceof Error ? error.message : '非法安装请求' }
  }

  const dirName = basename(pkgDir)
  if (!dirName || !/^[A-Za-z0-9._-]+$/.test(dirName)) {
    return { status: 'rejected', reason: `共享包目录名不合法，无法安装: ${dirName}` }
  }
  if (!existsSync(join(pkgDir, 'SKILL.md'))) {
    return { status: 'rejected', reason: `共享包缺少 SKILL.md: ${dirName}` }
  }

  const scan = scanPackage(pkgDir, true)
  if (scan.truncated) {
    return { status: 'rejected', reason: `共享包条目过多或不可读，无法安全安装: ${dirName}` }
  }
  if (isTooBig(scan.sizeBytes)) {
    return {
      status: 'rejected',
      reason: `共享包体积 ${(scan.sizeBytes / 1024 / 1024).toFixed(1)}MB 超过 ${(ENTERPRISE_SKILL_SIZE_LIMIT_BYTES / 1024 / 1024).toFixed(0)}MB 上限`,
    }
  }
  const sourceFingerprint = computeSkillFingerprint(scan.entries)
  const sourceVersion = readRawFrontmatterVersion(join(pkgDir, 'SKILL.md'))
  if (!isSemverVersion(sourceVersion)) {
    return { status: 'rejected', reason: `共享包 SKILL.md 的 version "${sourceVersion}" 不是 x.y.z 数字版本` }
  }

  const target: EnterpriseSkillInstallTarget = input.target === 'global' ? 'global' : 'project'
  let targetSkillsDir: string
  if (target === 'global') {
    targetSkillsDir = getDefaultSkillsDir()
  } else {
    const slug = await resolveWorkspaceSlug(input.workspaceSlug, input.projectPath)
    if (!slug) return { status: 'rejected', reason: '未确定当前项目，无法安装到项目 Skills' }
    targetSkillsDir = getWorkspaceSkillsDir(slug)
  }
  const targetPath = join(targetSkillsDir, dirName)
  const state = readEnterpriseSkillsState()
  const key = stateKey(target, dirName)
  const record = state[key]

  if (existsSync(targetPath)) {
    const localVersion = parseSkillVersion(targetPath)
    const localFingerprint = fingerprintPackage(targetPath)
    const decision = decideInstall({
      sourceVersion,
      localVersion,
      fingerprintEqual: !!record && !!localFingerprint && localFingerprint === record.localFingerprint,
    })
    if (decision === 'upToDate') {
      return { status: 'upToDate', version: localVersion, dirName }
    }
    if (decision === 'localModified') {
      return {
        status: 'localModified',
        dirName,
        localVersion,
        sourceVersion,
        message: `当前项目的 ${dirName} 与安装时内容不一致（本地版本 ${localVersion}，共享库 ${sourceVersion}），已拒绝覆盖。请先自行备份/合并本地改动，或删除该目录后重新安装。`,
      }
    }
  }

  await replaceSkillDirAtomically(pkgDir, targetPath)
  writeEnterpriseSkillsState({
    ...state,
    [key]: {
      sourceDir: resolve(dirname(pkgDir)),
      sourceVersion,
      sourceFingerprint,
      localFingerprint: sourceFingerprint,
      installedAt: Date.now(),
    },
  })
  console.log(`[企业 Skills] 已安装 ${dirName}@${sourceVersion} → ${targetPath}`)
  return { status: 'installed', targetDir: targetPath, version: sourceVersion, dirName }
}

/**
 * 覆盖安装：先把源复制进目标父目录下的隐藏临时目录，再把原目录改名成备份，
 * 最后把临时目录改名到位；中途失败则把备份改名回滚，绝不留下半份 Skill。
 */
async function replaceSkillDirAtomically(sourceDir: string, targetPath: string): Promise<void> {
  const parent = dirname(targetPath)
  const dirName = basename(targetPath)
  const tempPath = join(parent, `.${dirName}.installing-${randomUUID()}`)
  const hadTarget = existsSync(targetPath)
  let backupPath: string | null = null

  try {
    await cp(sourceDir, tempPath, { recursive: true, filter: enterpriseCopyFilter })
    if (hadTarget) {
      backupPath = join(getEnterpriseSkillBackupsDir(), `${dirName}.bak-${Date.now()}`)
      renameWithRetry(targetPath, backupPath)
    }
    if (hadTarget) {
      renameWithRetry(tempPath, targetPath)
    } else if (!renameIfDestinationAbsentWithRetry(tempPath, targetPath)) {
      throw new Error(`目标已存在同名 Skill: ${dirName}`)
    }
    if (backupPath) {
      console.log(`[企业 Skills] 覆盖安装已保留旧版本备份: ${backupPath}`)
    }
  } catch (error) {
    if (existsSync(tempPath)) {
      try {
        rmSyncWithRetry(tempPath, { recursive: true, force: true })
      } catch (cleanupError) {
        console.warn(`[企业 Skills] 清理安装临时目录失败: ${tempPath}`, cleanupError)
      }
    }
    if (backupPath && existsSync(backupPath) && !existsSync(targetPath)) {
      try {
        renameWithRetry(backupPath, targetPath)
        console.warn('[企业 Skills] 安装失败，已回滚原目录')
      } catch (rollbackError) {
        console.error(`[企业 Skills] 回滚失败，旧版本仍保存在: ${backupPath}`, rollbackError)
      }
    }
    throw error
  }
}
