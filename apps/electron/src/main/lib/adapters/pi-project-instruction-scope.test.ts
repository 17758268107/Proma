import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ProjectInstructionActivationRegistry,
  ProjectInstructionScopeController,
} from './pi-project-instruction-scope'
import { resolveProjectInstructions } from '../project-instruction-resolver'

const SUBDIR_RELATIVE = join('packages', 'foo')
const createdRoots: string[] = []

/** 建一个临时项目：根 AGENTS.md + 子目录指令文件。 */
function createProject(options: { subAgents?: string; subClaude?: string }): { root: string; subdir: string } {
  const root = mkdtempSync(join(tmpdir(), 'proma-scope-'))
  createdRoots.push(root)
  writeFileSync(join(root, 'AGENTS.md'), '# 根指令\n统一使用中文注释。\n', 'utf8')
  const subdir = join(root, SUBDIR_RELATIVE)
  mkdirSync(subdir, { recursive: true })
  if (options.subAgents) writeFileSync(join(subdir, 'AGENTS.md'), options.subAgents, 'utf8')
  if (options.subClaude) writeFileSync(join(subdir, 'CLAUDE.md'), options.subClaude, 'utf8')
  return { root, subdir }
}

function controllerFor(root: string, registry: ProjectInstructionActivationRegistry): ProjectInstructionScopeController {
  return new ProjectInstructionScopeController({
    projectRoot: root,
    cwd: root,
    initialSources: resolveProjectInstructions({ projectRoot: root }).sources,
    activatedRegistry: registry,
  })
}

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('子目录项目指令直接生效（v0.20.35 对齐）', () => {
  test('Given 子目录已有 AGENTS.md When 首次访问该目录 Then 工具调用不再被拦截', () => {
    const { root } = createProject({ subAgents: '# 子目录指令\n该包必须保持向后兼容。\n' })
    const controller = controllerFor(root, new ProjectInstructionActivationRegistry())

    const decision = controller.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })

    expect(decision?.block).not.toBe(true)
  })

  test('Given 工具调用放行 When 下一次 agent start Then 子目录指令并入系统提示词', () => {
    const { root } = createProject({ subAgents: '# 子目录指令\n该包必须保持向后兼容。\n' })
    const controller = controllerFor(root, new ProjectInstructionActivationRegistry())

    controller.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })
    const prompt = controller.appendPendingInstructions('BASE')

    expect(prompt).toContain('已按访问路径激活的项目指令')
    expect(prompt).toContain('该包必须保持向后兼容。')
    // 同一控制器再次取增量：没有新内容时原样返回。
    expect(controller.appendPendingInstructions('BASE')).toBe('BASE')
  })

  test('Given 同一轮多次访问子目录 When 指令已激活 Then 不重复注入也不拦截', () => {
    const { root } = createProject({ subAgents: '# 子目录指令\n该包必须保持向后兼容。\n' })
    const controller = controllerFor(root, new ProjectInstructionActivationRegistry())

    controller.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })
    controller.appendPendingInstructions('BASE')
    const second = controller.beforeToolCall({ toolName: 'edit', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })

    expect(second?.block).not.toBe(true)
    expect(controller.appendPendingInstructions('BASE')).toBe('BASE')
  })
})

describe('子目录项目指令跨轮生效（v0.20.32 对齐）', () => {
  test('Given 上一轮已激活子目录指令 When 新一轮控制器创建 Then 指令直接保留不再重新激活', () => {
    const { root } = createProject({ subAgents: '# 子目录指令\n该包必须保持向后兼容。\n' })
    const registry = new ProjectInstructionActivationRegistry()

    const first = controllerFor(root, registry)
    first.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })
    first.appendPendingInstructions('BASE')

    const second = controllerFor(root, registry)
    expect(second.appendPendingInstructions('BASE')).toContain('该包必须保持向后兼容。')

    const decision = second.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })
    expect(decision?.block).not.toBe(true)
    expect(second.appendPendingInstructions('BASE')).toBe('BASE')
  })

  test('Given 子目录指令被改写 When 新一轮访问该目录 Then 只注入最新版本', () => {
    const { root, subdir } = createProject({ subAgents: '# 子目录指令 v1\n旧规则。\n' })
    const registry = new ProjectInstructionActivationRegistry()

    const first = controllerFor(root, registry)
    first.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })
    expect(first.appendPendingInstructions('BASE')).toContain('旧规则。')

    writeFileSync(join(subdir, 'AGENTS.md'), '# 子目录指令 v2\n新规则。\n', 'utf8')
    const second = controllerFor(root, registry)
    // 过期的 v1 不再注入；访问该目录后由 v2 接管。
    expect(second.appendPendingInstructions('BASE')).toBe('BASE')
    second.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })
    const prompt = second.appendPendingInstructions('BASE')
    expect(prompt).toContain('新规则。')
    expect(prompt).not.toContain('旧规则。')
  })

  test('Given 子目录指令被删除 When 新一轮控制器创建 Then 悬空指令不再注入', () => {
    const { root, subdir } = createProject({ subAgents: '# 子目录指令\n该包必须保持向后兼容。\n' })
    const registry = new ProjectInstructionActivationRegistry()

    const first = controllerFor(root, registry)
    first.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })
    first.appendPendingInstructions('BASE')

    rmSync(join(subdir, 'AGENTS.md'))
    const second = controllerFor(root, registry)
    expect(second.appendPendingInstructions('BASE')).toBe('BASE')
  })
})

describe('legacy 项目指令门仍然生效', () => {
  test('Given 子目录只有 CLAUDE.md When 修改该目录其他文件 Then 仍要求先补 AGENTS.md', () => {
    const { root } = createProject({ subClaude: '# 旧指令\n保持兼容。\n' })
    const controller = controllerFor(root, new ProjectInstructionActivationRegistry())

    controller.beforeToolCall({ toolName: 'read', input: { path: join(SUBDIR_RELATIVE, 'index.ts') } })
    controller.appendPendingInstructions('BASE')
    const decision = controller.beforeToolCall({ toolName: 'edit', input: { path: join(SUBDIR_RELATIVE, 'other.ts') } })

    expect(decision?.block).toBe(true)
    expect(decision?.reason).toContain('AGENTS.md')
  })
})
