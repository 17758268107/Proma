import { describe, expect, test } from 'bun:test'
import { resolveVaultNewNoteFolder } from './vault-new-note-target'

describe('Vault 新建笔记落点统一（v0.20.0 对齐）', () => {
  test('Given 用户刚点开某个目录 When 从工具栏新建笔记 Then 笔记落在该聚焦目录而非 Inbox', () => {
    expect(resolveVaultNewNoteFolder({ focusedFolder: '项目 A/设计', selectedFile: 'README.md' }))
      .toBe('项目 A/设计')
  })

  test('Given 没有聚焦目录但在读一篇嵌套笔记 When 新建笔记 Then 落在该笔记所在目录', () => {
    expect(resolveVaultNewNoteFolder({ focusedFolder: null, selectedFile: '项目 A/需求.md' }))
      .toBe('项目 A')
  })

  test('Given 笔记就在根目录 When 新建笔记 Then 返回空表示按默认 Inbox 处理', () => {
    expect(resolveVaultNewNoteFolder({ focusedFolder: null, selectedFile: 'README.md' })).toBeNull()
  })

  test('Given 刚进入 Vault 什么都没选 When 新建笔记 Then 返回空保持原有默认落点', () => {
    expect(resolveVaultNewNoteFolder({ focusedFolder: null, selectedFile: null })).toBeNull()
  })

  test('Given 聚焦目录被清空 When 新建笔记 Then 回落到正在阅读的笔记目录', () => {
    expect(resolveVaultNewNoteFolder({ focusedFolder: '', selectedFile: 'a/b/c.md' })).toBe('a/b')
  })
})
