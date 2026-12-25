import { describe, expect, test } from 'bun:test'
import type { VaultTreeEntry } from '@proma/shared'
import { buildVaultTree } from './vault-tree-model'
import { flattenVaultTreeRows } from './vault-tree-rows'

function folderEntry(relativePath: string): VaultTreeEntry {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  return { kind: 'folder', relativePath, name }
}

function fileEntry(relativePath: string): VaultTreeEntry {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  return { kind: 'file', relativePath, name, size: 12, modifiedAt: 1 }
}

describe('Vault 文件树压平（v0.20.0 超大笔记库虚拟化）', () => {
  test('Given 全部折叠的笔记库 When 压平 Then 只出现一级目录与根目录笔记', () => {
    const tree = buildVaultTree([
      folderEntry('项目 A'),
      folderEntry('项目 B'),
      fileEntry('README.md'),
      fileEntry('项目 A/需求.md'),
    ])

    const rows = flattenVaultTreeRows(tree, new Set())

    expect(rows.map((row) => row.relativePath)).toEqual(['项目 A', '项目 B', 'README.md'])
    expect(rows.every((row) => row.depth === 0 && row.guideDepths.length === 0)).toBe(true)
  })

  test('Given 展开一级目录 When 压平 Then 其后代紧跟目录行之后且未展开兄弟不进入结果', () => {
    const tree = buildVaultTree([
      folderEntry('项目 A'),
      folderEntry('项目 A/子目录'),
      fileEntry('项目 A/需求.md'),
      fileEntry('项目 B/计划.md'),
    ])

    const rows = flattenVaultTreeRows(tree, new Set(['项目 A']))

    expect(rows.map((row) => row.relativePath)).toEqual([
      '项目 A',
      '项目 A/子目录',
      '项目 A/需求.md',
      '项目 B',
    ])
  })

  test('Given 多层展开 When 压平 Then 每行的深度与引导线对应其所在容器与祖先容器', () => {
    const tree = buildVaultTree([folderEntry('a/b/c'), fileEntry('a/b/c/deep.md')])

    const rows = flattenVaultTreeRows(tree, new Set(['a', 'a/b', 'a/b/c']))

    expect(rows.map((row) => [row.relativePath, row.depth, row.guideDepths])).toEqual([
      ['a', 0, []],
      ['a/b', 1, [0]],
      ['a/b/c', 2, [0, 1]],
      ['a/b/c/deep.md', 3, [0, 1, 2]],
    ])
  })

  test('Given 目录与笔记混排 When 压平 Then 目录按数值感知排序在前、笔记在后', () => {
    const tree = buildVaultTree([
      folderEntry('章节10'),
      folderEntry('章节2'),
      fileEntry('b.md'),
      fileEntry('a10.md'),
      fileEntry('a2.md'),
    ])

    const rows = flattenVaultTreeRows(tree, new Set())

    expect(rows.map((row) => row.relativePath)).toEqual(['章节2', '章节10', 'a2.md', 'a10.md', 'b.md'])
  })

  test('Given 几千条笔记的笔记库 When 压平 Then 行数始终等于屏幕可见行数而非总量', () => {
    const entries: VaultTreeEntry[] = []
    for (let index = 0; index < 60; index++) {
      entries.push(folderEntry(`目录${index}`))
      for (let note = 0; note < 60; note++) {
        entries.push(fileEntry(`目录${index}/笔记${note}.md`))
      }
    }
    const tree = buildVaultTree(entries)

    expect(flattenVaultTreeRows(tree, new Set()).length).toBe(60)
    expect(flattenVaultTreeRows(tree, new Set(['目录0'])).length).toBe(60 + 1 + 60 - 1)
    expect(flattenVaultTreeRows(tree, new Set(entries.filter((entry) => entry.kind === 'folder').map((entry) => entry.relativePath))).length)
      .toBe(3660)
  })
})
