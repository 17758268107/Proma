import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removePathWithoutFollowingLinks } from './safe-remove'

/** 创建带标签的临时根目录 */
function makeTempRoot(label: string): string {
  return mkdtempSync(join(tmpdir(), `proma-safe-remove-${label}-`))
}

describe('安全删除文件树', () => {
  test('Given 多层嵌套目录 When 删除根目录 Then 全部子项与目录本身都被移除', () => {
    const root = makeTempRoot('nested')
    try {
      mkdirSync(join(root, 'tree', 'a', 'b'), { recursive: true })
      writeFileSync(join(root, 'tree', 'top.txt'), 'top')
      writeFileSync(join(root, 'tree', 'a', 'mid.txt'), 'mid')
      writeFileSync(join(root, 'tree', 'a', 'b', 'leaf.txt'), 'leaf')

      const result = removePathWithoutFollowingLinks(join(root, 'tree'))

      expect(result.removed).toBe(true)
      // 目录 + 3 个文件 + 中间 2 层目录 = 6 项
      expect(result.deletedCount).toBe(6)
      expect(existsSync(join(root, 'tree'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given 单个文件 When 删除 Then 文件消失且只计数一次', () => {
    const root = makeTempRoot('file')
    try {
      const filePath = join(root, 'note.md')
      writeFileSync(filePath, '# note')

      const result = removePathWithoutFollowingLinks(filePath)

      expect(result.removed).toBe(true)
      expect(result.deletedCount).toBe(1)
      expect(existsSync(filePath)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given 目标本就不存在 When 删除 Then 不抛错并报告已移除', () => {
    const root = makeTempRoot('absent')
    try {
      const result = removePathWithoutFollowingLinks(join(root, 'missing', 'deeper'))
      expect(result.removed).toBe(true)
      expect(result.deletedCount).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given 空目录 When 删除 Then 目录被移除', () => {
    const root = makeTempRoot('empty')
    try {
      const dirPath = join(root, 'empty-dir')
      mkdirSync(dirPath)

      const result = removePathWithoutFollowingLinks(dirPath)

      expect(result.removed).toBe(true)
      expect(result.deletedCount).toBe(1)
      expect(existsSync(dirPath)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given 目录内含指向外部的链接 When 删除目录 Then 只移除链接本身，目标内容保留', () => {
    const root = makeTempRoot('link')
    try {
      const external = join(root, 'external')
      const tree = join(root, 'tree')
      mkdirSync(join(external, 'keep'), { recursive: true })
      writeFileSync(join(external, 'keep', 'precious.txt'), 'precious')
      mkdirSync(tree)

      const linkPath = join(tree, 'linked')
      try {
        symlinkSync(external, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        // 无权限创建链接（例如未开启开发者模式的 Windows）时跳过本用例
        console.warn('[safe-remove] 当前环境无法创建链接，跳过链接用例')
        return
      }

      const result = removePathWithoutFollowingLinks(tree)

      expect(result.removed).toBe(true)
      expect(existsSync(tree)).toBe(false)
      // 外部目录及其内容完全不受影响
      expect(existsSync(join(external, 'keep', 'precious.txt'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
