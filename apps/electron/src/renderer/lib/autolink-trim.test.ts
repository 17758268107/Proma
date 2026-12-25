import { describe, expect, test } from 'bun:test'
import { isCjkOrFullwidthChar, remarkAutolinkCjkTrim, splitAutolinkText } from './autolink-trim'
import type { AutolinkMdastNode } from './autolink-trim'

describe('裸链接中文/全角符号裁剪（v0.24.68 对齐）', () => {
  test('Given 裸链接紧邻中文 When 拆出 URL Then 中文还给正文', () => {
    expect(splitAutolinkText('https://example.com/a这里')).toEqual({
      url: 'https://example.com/a',
      trailing: '这里',
    })
  })

  test('Given 裸链接紧邻全角括号 When 拆出 URL Then 括号内容还给正文', () => {
    expect(splitAutolinkText('https://example.com/b（说明）后续')).toEqual({
      url: 'https://example.com/b',
      trailing: '（说明）后续',
    })
  })

  test('Given 纯 ASCII URL When 拆分 Then 不裁剪', () => {
    expect(splitAutolinkText('https://example.com/path?q=1&x=2')).toEqual({
      url: 'https://example.com/path?q=1&x=2',
      trailing: '',
    })
  })

  test('Given URL 末尾带英文标点 When 拆分 Then 剥离尾部标点', () => {
    expect(splitAutolinkText('https://example.com/a。')).toEqual({
      url: 'https://example.com/a',
      trailing: '。',
    })
    expect(splitAutolinkText('https://example.com/a.')).toEqual({
      url: 'https://example.com/a',
      trailing: '.',
    })
  })

  test('Given 判定单个字符 When 检查 CJK 与全角 Then 区分 ASCII 字符', () => {
    expect(isCjkOrFullwidthChar('这')).toBe(true)
    expect(isCjkOrFullwidthChar('（')).toBe(true)
    expect(isCjkOrFullwidthChar('a')).toBe(false)
    expect(isCjkOrFullwidthChar('/')).toBe(false)
  })
})

function bareLink(url: string, span = url.length): AutolinkMdastNode {
  return {
    type: 'link',
    url,
    children: [{ type: 'text', value: url }],
    position: { start: { offset: 2 }, end: { offset: 2 + span } },
  }
}

describe('remark 裸链接裁剪插件', () => {
  test('Given GFM 裸链接吞进中文 When 应用插件 Then URL 截断且中文还原为正文节点', () => {
    // Given 一个裸链接节点，URL 里被吞进了中文
    const tree: AutolinkMdastNode = { type: 'root', children: [bareLink('https://example.com/a这里')] }
    // When 应用插件
    remarkAutolinkCjkTrim()(tree)
    // Then 链接 URL 被截断，中文作为独立 text 节点跟在后面
    const link = tree.children?.[0]
    expect(link?.url).toBe('https://example.com/a')
    expect(link?.children?.[0]?.value).toBe('https://example.com/a')
    expect(tree.children?.[1]).toEqual({ type: 'text', value: '这里' })
  })

  test('Given 显式 Markdown 链接 When 应用插件 Then 不改写', () => {
    // Given 源码跨度大于 URL 长度（形如 [text](url) 或 <url>）
    const tree: AutolinkMdastNode = { type: 'root', children: [bareLink('https://example.com/a', 40)] }
    // When 应用插件
    remarkAutolinkCjkTrim()(tree)
    // Then 保持不变，且没有插入尾随文本节点
    expect(tree.children?.[0]?.url).toBe('https://example.com/a')
    expect(tree.children).toHaveLength(1)
  })

  test('Given 嵌套在段落中的裸链接 When 应用插件 Then 递归裁剪', () => {
    const tree: AutolinkMdastNode = {
      type: 'root',
      children: [{ type: 'paragraph', children: [bareLink('https://example.com/x（注）')] }],
    }
    remarkAutolinkCjkTrim()(tree)
    const paragraph = tree.children?.[0]
    expect(paragraph?.children?.[0]?.url).toBe('https://example.com/x')
    expect(paragraph?.children?.[1]).toEqual({ type: 'text', value: '（注）' })
  })
})
