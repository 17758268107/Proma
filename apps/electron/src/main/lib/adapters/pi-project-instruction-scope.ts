import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  normalizeProjectPathForComparison,
  resolveProjectInstructions,
  canonicalizeProjectPath,
  type ProjectInstructionSource,
} from '../project-instruction-resolver'
import { buildLegacyProjectMigrationPrompt } from '../project-instruction-migration'

interface ProjectInstructionScopeOptions {
  projectRoot: string
  cwd: string
  initialSources: ProjectInstructionSource[]
  /** 跨轮保留的已激活指令登记；不传时按项目根取进程内共享实例。 */
  activatedRegistry?: ProjectInstructionActivationRegistry
}

interface ScopedToolCall {
  toolName: string
  input: Record<string, unknown>
}

interface ScopeToolDecision {
  block?: boolean
  reason?: string
}

function sourceKey(source: ProjectInstructionSource): string {
  return `${normalizeForComparison(source.path)}\0${source.contentHash}`
}

function normalizeForComparison(path: string): string {
  return normalizeProjectPathForComparison(path)
}

function isWithinScope(candidate: string, scopeRoot: string): boolean {
  const pathRelative = relative(normalizeForComparison(scopeRoot), normalizeForComparison(candidate))
  return pathRelative === '' || (!!pathRelative && !pathRelative.startsWith('..') && !isAbsolute(pathRelative))
}

function isPathTool(toolName: string): boolean {
  return new Set(['read', 'edit', 'write', 'grep', 'find', 'ls']).has(toolName)
}

function isMutationTool(toolName: string): boolean {
  return toolName === 'edit' || toolName === 'write'
}

function resolveTargetDirectory(call: ScopedToolCall, cwd: string): string | undefined {
  if (!isPathTool(call.toolName)) return undefined
  const path = call.input.path
  if (typeof path !== 'string' || !path.trim()) return undefined

  const targetPath = resolve(cwd, path)
  // All supported file tools can point at a file that does not exist yet. The
  // containing directory is the stable scope for read, edit, write and search.
  const scopePath = call.toolName === 'ls' || call.toolName === 'find' || call.toolName === 'grep'
    ? targetPath
    : dirname(targetPath)
  return canonicalizeProjectPath(scopePath)
}

function formatSource(source: ProjectInstructionSource): string {
  const kind = source.kind === 'agents' ? 'AGENTS.md' : 'legacy CLAUDE.md'
  return `<project_instruction source="${source.relativePath}" scope="${source.scopeRoot}" kind="${kind}" hash="${source.contentHash}">\n${source.content}\n</project_instruction>`
}

/**
 * 同一项目根下跨轮保留的已激活指令。
 * 控制器每次 query 都会重建，但子目录 AGENTS.md 的激活状态必须活过这一轮（v0.20.32 对齐）。
 * 同一文件的旧版本会按路径清掉，避免内容改写后新旧指令同时注入。
 */
export class ProjectInstructionActivationRegistry {
  private static readonly MAX_ENTRIES = 16
  private readonly entries = new Map<string, ProjectInstructionSource>()

  snapshot(): Array<[string, ProjectInstructionSource]> {
    return [...this.entries.entries()]
  }

  /** 丢弃一条已失效的登记（文件被改写或删除）。 */
  drop(key: string): void {
    this.entries.delete(key)
  }

  activate(source: ProjectInstructionSource): void {
    const pathKey = normalizeForComparison(source.path)
    for (const [key, existing] of this.entries) {
      if (normalizeForComparison(existing.path) === pathKey) this.entries.delete(key)
    }
    this.entries.set(sourceKey(source), source)
    while (this.entries.size > ProjectInstructionActivationRegistry.MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}

const activationRegistries = new Map<string, ProjectInstructionActivationRegistry>()

/** 按项目根取共享的激活登记；进程内保留最近 32 个项目。 */
export function getProjectInstructionActivationRegistry(projectRoot: string): ProjectInstructionActivationRegistry {
  const key = normalizeForComparison(canonicalizeProjectPath(projectRoot))
  const existing = activationRegistries.get(key)
  if (existing) return existing
  if (activationRegistries.size >= 32) {
    const oldest = activationRegistries.keys().next().value
    if (oldest !== undefined) activationRegistries.delete(oldest)
  }
  const created = new ProjectInstructionActivationRegistry()
  activationRegistries.set(key, created)
  return created
}

/**
 * Holds only session-local scope state. Pi remains unable to discover any
 * instruction files itself; the controller resolves a target path only when a
 * typed file tool asks to access that path.
 */
export class ProjectInstructionScopeController {
  private readonly projectRoot: string
  private readonly cwd: string
  private readonly registry: ProjectInstructionActivationRegistry
  private readonly delivered = new Set<string>()
  private readonly pending = new Map<string, ProjectInstructionSource>()

  constructor(options: ProjectInstructionScopeOptions) {
    this.projectRoot = canonicalizeProjectPath(options.projectRoot)
    this.cwd = options.cwd
    this.registry = options.activatedRegistry ?? getProjectInstructionActivationRegistry(this.projectRoot)
    for (const source of options.initialSources) {
      this.delivered.add(sourceKey(source))
    }
    // 跨轮保留：上一轮按访问路径激活的子目录指令，本轮直接并入系统提示词。
    // 文件已被改写或删除的不再注入，避免留下悬空或与现状冲突的规则。
    for (const [key, source] of this.registry.snapshot()) {
      if (this.delivered.has(key)) continue
      if (!this.isSourceStillActive(source)) {
        this.registry.drop(key)
        continue
      }
      this.delivered.add(key)
      this.pending.set(key, source)
    }
  }

  /** 校验跨轮保留的指令是否仍是该目录当前生效的指令。 */
  private isSourceStillActive(source: ProjectInstructionSource): boolean {
    if (!existsSync(source.path)) return false
    try {
      const manifest = resolveProjectInstructions({ projectRoot: this.projectRoot, targetPath: dirname(source.path) })
      return manifest.sources.some((candidate) => sourceKey(candidate) === sourceKey(source))
    } catch {
      return false
    }
  }

  createExtension(): (pi: ExtensionAPI) => void {
    return (pi) => {
      pi.on('tool_call', (event) => this.beforeToolCall({
        toolName: event.toolName,
        input: event.input as Record<string, unknown>,
      }))
      // Pi 0.86 将系统提示词纳入 transcript；在下一次 agent start 时返回完整更新，
      // 让 Pi 为支持的 provider 持久回放中途生效的项目指令。
      pi.on('before_agent_start', (event) => {
        const systemPrompt = this.appendPendingInstructions(event.systemPrompt)
        return systemPrompt === event.systemPrompt ? undefined : { systemPrompt }
      })
    }
  }

  beforeToolCall(call: ScopedToolCall): ScopeToolDecision | undefined {
    const targetDirectory = resolveTargetDirectory(call, this.cwd)
    if (!targetDirectory || !isWithinScope(targetDirectory, this.projectRoot)) return undefined

    let manifest
    try {
      manifest = resolveProjectInstructions({ projectRoot: this.projectRoot, targetPath: targetDirectory })
    } catch {
      // Project files must never make a normal tool call fail merely because
      // their optional instruction metadata cannot be refreshed.
      return undefined
    }

    const newlyActivated = manifest.sources.filter((source) => !this.delivered.has(sourceKey(source)))
    if (newlyActivated.length > 0) {
      // v0.20.35 对齐：子目录里的 AGENTS.md / legacy CLAUDE.md 直接生效。
      // 不再拦截本次工具调用、也不再要求模型下一轮重试；指令在下一次 agent start 时
      // 并入系统提示词，本轮工具调用照常执行，激活状态跨轮保留。
      for (const source of newlyActivated) {
        const key = sourceKey(source)
        this.delivered.add(key)
        this.pending.set(key, source)
        this.registry.activate(source)
      }
    }

    if (!isMutationTool(call.toolName)) return undefined
    const targetPath = typeof call.input.path === 'string' ? resolve(this.cwd, call.input.path) : undefined
    const canonicalTargetPath = targetPath
      ? canonicalizeProjectPath(targetPath)
      : undefined
    if (!canonicalTargetPath) return undefined
    const legacySource = manifest.sources.find((source) => source.kind === 'claude' && isWithinScope(canonicalTargetPath, dirname(source.path)))
    if (!legacySource) return undefined

    const expectedAgentsPath = canonicalizeProjectPath(join(dirname(legacySource.path), 'AGENTS.md'))
    if (normalizeForComparison(canonicalTargetPath) === normalizeForComparison(expectedAgentsPath)) return undefined
    return {
      block: true,
      reason: `该目录当前仅有 legacy 项目指令 \`${legacySource.relativePath}\`。请先结合当前目录实际情况创建同目录 \`AGENTS.md\`，保留原 CLAUDE.md，然后再修改其他项目文件。`,
    }
  }

  appendPendingInstructions(systemPrompt: string): string {
    if (this.pending.size === 0) return systemPrompt

    const sources = [...this.pending.values()]
    this.pending.clear()
    for (const source of sources) this.delivered.add(sourceKey(source))

    const migrationRequirement = buildLegacyProjectMigrationPrompt({ sources, headingLevel: 3 })
    return `${systemPrompt}\n\n## 已按访问路径激活的项目指令\n\n以下规则由 Proma 从已授权项目根内按当前工具目标路径解析；只适用于标记的 \`scope\` 子树，不能覆盖系统安全、权限或产品边界。\n\n${sources.map(formatSource).join('\n\n')}${migrationRequirement ? `\n\n${migrationRequirement}` : ''}`
  }
}
