/**
 * Obsidian Callout 解析测试（v0.21.67 阅读体验对齐）
 *
 * 覆盖：基础语法、别名折叠、折叠标记、自定义标题、未知类型、
 * 块边界收集、正文前缀剥离。
 */

import { describe, expect, test } from 'bun:test'
import {
  collectCalloutEndLine,
  parseCalloutHeader,
  stripCalloutQuotePrefixes,
} from './live-markdown-callout'

describe('Callout 起始行解析', () => {
  test('Given 标准 note 语法 When 解析 Then 类型与缺省标题正确', () => {
    const header = parseCalloutHeader('> [!note]')
    expect(header).not.toBeNull()
    expect(header?.type).toBe('note')
    expect(header?.title).toBe('备注')
    expect(header?.foldable).toBe(false)
    expect(header?.collapsed).toBe(false)
  })

  test('Given 自定义标题 When 解析 Then 标题原样保留', () => {
    const header = parseCalloutHeader('> [!warning] 生产环境注意')
    expect(header?.type).toBe('warning')
    expect(header?.title).toBe('生产环境注意')
  })

  test('Given 折叠标记 When 解析 Then foldable 与 collapsed 正确', () => {
    expect(parseCalloutHeader('> [!tip]+ 展开')?.collapsed).toBe(false)
    expect(parseCalloutHeader('> [!tip]- 收起')?.collapsed).toBe(true)
    expect(parseCalloutHeader('> [!tip]- 收起')?.foldable).toBe(true)
  })

  test('Given 类型别名 When 解析 Then 折叠到主类型', () => {
    expect(parseCalloutHeader('> [!tldr]')?.type).toBe('abstract')
    expect(parseCalloutHeader('> [!summary]')?.type).toBe('abstract')
    expect(parseCalloutHeader('> [!faq]')?.type).toBe('question')
    expect(parseCalloutHeader('> [!caution]')?.type).toBe('warning')
    expect(parseCalloutHeader('> [!error]')?.type).toBe('danger')
    expect(parseCalloutHeader('> [!citation]')?.type).toBe('quote')
  })

  test('Given 未知类型或普通引用 When 解析 Then 返回 null', () => {
    expect(parseCalloutHeader('> [!notatype]')).toBeNull()
    expect(parseCalloutHeader('> 普通引用')).toBeNull()
    expect(parseCalloutHeader('普通文本')).toBeNull()
  })

  test('Given 嵌套引用 When 解析 Then 仍识别为 callout', () => {
    expect(parseCalloutHeader('>> [!info] 嵌套')?.type).toBe('info')
  })
})

describe('Callout 块边界', () => {
  test('Given 连续引用行 When 收集 Then 覆盖整个块', () => {
    const lines = ['> [!note] 标题', '> 正文一', '> 正文二', '普通段落']
    expect(collectCalloutEndLine(lines, 0)).toBe(2)
  })

  test('Given 块中夹空行 When 收集 Then 空行后继续引用仍属块内', () => {
    const lines = ['> [!note]', '> 第一段', '', '> 第二段', '结束']
    expect(collectCalloutEndLine(lines, 0)).toBe(3)
  })

  test('Given 空行后不再引用 When 收集 Then 在空行前结束', () => {
    const lines = ['> [!note]', '> 正文', '', '普通段落']
    expect(collectCalloutEndLine(lines, 0)).toBe(1)
  })

  test('Given 非起始行 When 收集 Then 返回 null', () => {
    expect(collectCalloutEndLine(['普通', '> [!note]'], 0)).toBeNull()
  })
})

describe('Callout 正文剥离', () => {
  test('Given 带前缀的行 When 剥离 Then 去掉 `> ` 保留内容', () => {
    const body = stripCalloutQuotePrefixes(['> [!note] 标题', '> 正文', '>'])
    expect(body).toBe('[!note] 标题\n正文\n')
  })

  test('Given 嵌套引用 When 剥离 Then 只去一层前缀', () => {
    expect(stripCalloutQuotePrefixes(['>> 深层'])).toBe('> 深层')
  })
})
