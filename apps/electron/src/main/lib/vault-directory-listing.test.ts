import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createVaultFileSystem } from './vault-service'

let root = ''

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'proma-vault-'))
  writeFileSync(join(root, 'README.md'), '# 首页')
  mkdirSync(join(root, '工作笔记'))
  writeFileSync(join(root, '工作笔记', '周会.md'), '# 周会')
  mkdirSync(join(root, '工作笔记', '项目'))
  writeFileSync(join(root, '工作笔记', '项目', '里程碑.md'), '# 里程碑')
  mkdirSync(join(root, '.obsidian'))
  writeFileSync(join(root, '.obsidian', 'config.json'), '{}')
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('Vault 目录按需加载（v0.20.5 对齐）', () => {
  test('Given 笔记库 When 列出根目录 Then 只返回第一层的文件夹与笔记', () => {
    const listing = createVaultFileSystem(root).listDirectory('')
    const paths = listing.entries.map((entry) => entry.relativePath)

    expect(paths).toContain('README.md')
    expect(paths).toContain('工作笔记')
    expect(paths).not.toContain('工作笔记/周会.md')
    expect(listing.truncated).toBe(false)
  })

  test('Given 已展开的目录 When 列出其子项 Then 不递归到更深层级', () => {
    const listing = createVaultFileSystem(root).listDirectory('工作笔记')
    const paths = listing.entries.map((entry) => entry.relativePath)

    expect(paths).toEqual(['工作笔记/周会.md', '工作笔记/项目'].sort((a, b) => a.localeCompare(b)))
    expect(paths).not.toContain('工作笔记/项目/里程碑.md')
  })

  test('Given 隐藏目录 When 列出根目录 Then 跳过不展示', () => {
    const listing = createVaultFileSystem(root).listDirectory('')

    expect(listing.entries.some((entry) => entry.relativePath === '.obsidian')).toBe(false)
  })

  test('Given 目录不存在 When 列出其子项 Then 返回空列表而不是抛错', () => {
    const listing = createVaultFileSystem(root).listDirectory('不存在的目录')

    expect(listing.entries).toEqual([])
    expect(listing.truncated).toBe(false)
    expect(listing.relativePath).toBe('不存在的目录')
  })

  test('Given 根目录 When 用点号表示 Then 与空串等价', () => {
    const fs = createVaultFileSystem(root)

    expect(fs.listDirectory('.').entries).toEqual(fs.listDirectory('').entries)
  })

  test('Given 越界路径 When 列出其子项 Then 拒绝访问', () => {
    expect(() => createVaultFileSystem(root).listDirectory('../outside')).toThrow()
  })
})
