import { describe, expect, test } from 'bun:test'
import { getVaultParentPath, mergeVaultDirectoryEntries } from './vault-tree-model'
import type { VaultTreeEntry } from '@proma/shared'

function file(relativePath: string): VaultTreeEntry {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  return { kind: 'file', relativePath, name, size: 10, modifiedAt: 1000 }
}

function folder(relativePath: string): VaultTreeEntry {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  return { kind: 'folder', relativePath, name }
}

// 合并结果的顺序由 localeCompare 决定（与全量列表一致），断言只关心条目集合与去重。
function pathSet(entries: VaultTreeEntry[]): string[] {
  return entries.map((entry) => entry.relativePath).sort((a, b) => a.localeCompare(b))
}

describe('目录父路径（v0.20.5 按需加载）', () => {
  test('Given 根目录下的条目 When 取父目录 Then 返回空串', () => {
    expect(getVaultParentPath('README.md')).toBe('')
    expect(getVaultParentPath('工作笔记')).toBe('')
  })

  test('Given 嵌套条目 When 取父目录 Then 返回其所在目录', () => {
    expect(getVaultParentPath('工作笔记/周会.md')).toBe('工作笔记')
    expect(getVaultParentPath('a/b/c/d.md')).toBe('a/b/c')
  })
})

describe('按目录合并文件树（v0.20.5 按需加载）', () => {
  test('Given 已加载根目录 When 展开子目录 Then 只新增该目录的子项', () => {
    const current = [folder('工作笔记'), file('README.md')]
    const merged = mergeVaultDirectoryEntries(current, {
      relativePath: '工作笔记',
      entries: [file('工作笔记/周会.md'), file('工作笔记/复盘.md')],
      truncated: false,
    })

    expect(pathSet(merged)).toEqual([
      'README.md',
      '工作笔记',
      '工作笔记/周会.md',
      '工作笔记/复盘.md',
    ].sort((a, b) => a.localeCompare(b)))
  })

  test('Given 目录已加载过 When 再次刷新该目录 Then 旧子项被替换不重复', () => {
    const current = [file('工作笔记/周会.md'), file('工作笔记/旧稿.md'), file('README.md')]
    const merged = mergeVaultDirectoryEntries(current, {
      relativePath: '工作笔记',
      entries: [file('工作笔记/周会.md')],
      truncated: false,
    })

    expect(pathSet(merged)).toEqual(['README.md', '工作笔记/周会.md'].sort((a, b) => a.localeCompare(b)))
  })

  test('Given 更深层级已加载 When 刷新上层目录 Then 深层条目原样保留', () => {
    const current = [file('工作笔记/项目/里程碑.md')]
    const merged = mergeVaultDirectoryEntries(current, {
      relativePath: '',
      entries: [folder('工作笔记')],
      truncated: false,
    })

    expect(pathSet(merged)).toEqual(['工作笔记', '工作笔记/项目/里程碑.md'].sort((a, b) => a.localeCompare(b)))
  })

  test('Given 空目录 When 加载 Then 返回排序稳定的结果', () => {
    const merged = mergeVaultDirectoryEntries([], { relativePath: '', entries: [], truncated: true })
    expect(merged).toEqual([])
  })
})
