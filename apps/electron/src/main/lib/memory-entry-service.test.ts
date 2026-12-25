/**
 * 单条记忆维护（v0.22.0）行为测试
 *
 * 覆盖：条目解析稳定 id、单条增删改不重写其余行、外部修改冲突检测、
 * 跨层检索命中行号，以及行尾风格（CRLF）保留。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addMemoryEntry,
  deleteMemoryEntry,
  parseMemoryEntries,
  readEntryDocument,
  searchMemoryEntries,
  updateMemoryEntry,
} from './memory-entry-service'
import { getFileFingerprint } from './memory-file-paths'
import { MEMORY_CONFLICT_CODE } from '../../types/memory'
import type { MemoryEntryScope } from '../../types/memory'

const SCOPE: MemoryEntryScope = { layer: 'project-memory', workspaceSlug: 'demo', relativePath: 'MEMORY.md' }

function withTempFile(content: string, name = 'MEMORY.md'): { dir: string; filePath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'proma-memory-entry-'))
  const filePath = join(dir, name)
  writeFileSync(filePath, content, 'utf-8')
  return { dir, filePath, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('记忆条目解析', () => {
  test('Given 列表项与小节混合 When 解析 Then 小节与列表项都被识别且 id 稳定可复现', () => {
    const content = ['# 索引', '', '- 偏好简洁回复', '- 使用中文', '', '## 工作习惯', '', '早上先看邮件', ''].join('\n')
    const first = parseMemoryEntries(content, SCOPE)
    const second = parseMemoryEntries(content, SCOPE)
    // 一级小节包含全文；二级小节包含自身正文；两条列表项各自独立。
    expect(first.map((entry) => entry.kind)).toEqual(['section', 'list-item', 'list-item', 'section'])
    expect(first.map((entry) => entry.id)).toEqual(second.map((entry) => entry.id))
    expect(first[0]!.headingPath).toEqual([])
    expect(first[3]!.headingPath).toEqual(['索引'])
    expect(first[3]!.text).toContain('早上先看邮件')
  })

  test('Given 空小节 When 解析 Then 只保留标题行本身，便于整段删除', () => {
    const entries = parseMemoryEntries('# 索引\n\n## 空小节\n\n## 有内容\n正文\n', SCOPE)
    const emptySection = entries.find((entry) => entry.text === '## 空小节')
    expect(emptySection).toBeDefined()
    expect(emptySection!.text).not.toContain('有内容')
  })
})

describe('单条维护', () => {
  test('Given 已有两条记忆 When 新增一条 Then 其余行逐字保持不变', () => {
    const original = '# 索引\n\n- 第一条\n- 第二条\n'
    const { filePath, cleanup } = withTempFile(original)
    try {
      addMemoryEntry(filePath, SCOPE, { kind: 'list-item', text: '第三条' })
      const next = readFileSync(filePath, 'utf-8')
      expect(next).toContain('- 第一条\n- 第二条\n- 第三条')
      expect(next.startsWith('# 索引\n\n')).toBe(true)
    } finally {
      cleanup()
    }
  })

  test('Given 列表项缺少标记 When 新增 Then 自动补全为列表项', () => {
    const { filePath, cleanup } = withTempFile('- 已有\n')
    try {
      addMemoryEntry(filePath, SCOPE, { kind: 'list-item', text: '新条目' })
      expect(readFileSync(filePath, 'utf-8')).toContain('- 新条目')
    } finally {
      cleanup()
    }
  })

  test('Given 指定 afterEntryId When 新增 Then 插入到该条目之后', () => {
    const { filePath, cleanup } = withTempFile('- A\n- B\n- C\n')
    try {
      const doc = readEntryDocument(filePath, SCOPE)
      const first = doc.entries[0]!
      addMemoryEntry(filePath, SCOPE, { kind: 'list-item', text: 'X', afterEntryId: first.id })
      expect(readFileSync(filePath, 'utf-8')).toBe('- A\n- X\n- B\n- C\n')
    } finally {
      cleanup()
    }
  })

  test('Given 已有条目 When 更新 Then 只替换该条目文本', () => {
    const { filePath, cleanup } = withTempFile('# 索引\n\n- 旧偏好\n\n## 小节\n旧正文\n')
    try {
      const doc = readEntryDocument(filePath, SCOPE)
      const listItem = doc.entries.find((entry) => entry.kind === 'list-item')!
      updateMemoryEntry(filePath, SCOPE, listItem.id, '- 新偏好')
      const next = readFileSync(filePath, 'utf-8')
      expect(next).toContain('- 新偏好')
      expect(next).not.toContain('旧偏好')
      expect(next).toContain('## 小节\n旧正文')
    } finally {
      cleanup()
    }
  })

  test('Given 已有条目 When 删除 Then 其余内容与行尾风格保持不变', () => {
    const { filePath, cleanup } = withTempFile('- A\r\n- B\r\n')
    try {
      const doc = readEntryDocument(filePath, SCOPE)
      deleteMemoryEntry(filePath, SCOPE, doc.entries[0]!.id)
      expect(readFileSync(filePath, 'utf-8')).toBe('- B\r\n')
    } finally {
      cleanup()
    }
  })

  test('Given 文件已被外部修改 When 携带旧指纹写入 Then 抛出 MEMORY_CONFLICT', () => {
    const { filePath, cleanup } = withTempFile('- A\n')
    try {
      const stale = getFileFingerprint(filePath)!
      writeFileSync(filePath, '- A\n- 外部新增\n', 'utf-8')
      expect(() => addMemoryEntry(filePath, SCOPE, { kind: 'list-item', text: 'B' }, { expected: stale }))
        .toThrow(MEMORY_CONFLICT_CODE)
      // 冲突时不得写入
      expect(readFileSync(filePath, 'utf-8')).toBe('- A\n- 外部新增\n')
    } finally {
      cleanup()
    }
  })

  test('Given 用户确认覆盖 When force 写入 Then 正常写入', () => {
    const { filePath, cleanup } = withTempFile('- A\n')
    try {
      const stale = getFileFingerprint(filePath)!
      writeFileSync(filePath, '- A\n- 外部新增\n', 'utf-8')
      addMemoryEntry(filePath, SCOPE, { kind: 'list-item', text: 'B' }, { expected: stale, force: true })
      expect(readFileSync(filePath, 'utf-8')).toContain('- B')
    } finally {
      cleanup()
    }
  })
})

describe('跨层检索', () => {
  test('Given 多个文件 When 检索关键词 Then 返回命中条目与 1-based 行号', () => {
    const { dir, filePath, cleanup } = withTempFile('- 偏好中文\n- 喜欢简洁\n')
    try {
      const hits = searchMemoryEntries('简洁', [
        { filePath, scope: SCOPE },
      ])
      expect(hits).toHaveLength(1)
      expect(hits[0]!.lineNumber).toBe(2)
      expect(hits[0]!.snippet).toContain('简洁')
    } finally {
      cleanup()
      void dir
    }
  })

  test('Given 空查询 When 检索 Then 返回空数组', () => {
    const { filePath, cleanup } = withTempFile('- A\n')
    try {
      expect(searchMemoryEntries('   ', [{ filePath, scope: SCOPE }])).toEqual([])
    } finally {
      cleanup()
    }
  })
})
