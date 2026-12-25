import { describe, expect, test } from 'bun:test'
import { normalizeStreamingMarkdownTables } from './markdown-streaming-tables'

describe('流式 Markdown 表格稳定化（v0.20.0 对齐）', () => {
  test('Given 表格某一行只打了一半 When 渲染前归一化 Then 补上收尾竖线且已完成行不动', () => {
    const result = normalizeStreamingMarkdownTables('| 名称 | 说明 |\n| --- | --- |\n| 用')
    expect(result).toBe('| 名称 | 说明 |\n| --- | --- |\n| 用 |')
  })

  test('Given 表头刚到分隔行还没来 When 渲染前归一化 Then 补出与列数一致的分隔行', () => {
    const result = normalizeStreamingMarkdownTables('先看下面这张表：\n\n| 名称 | 说明 | 状态')
    expect(result).toBe('先看下面这张表：\n\n| 名称 | 说明 | 状态 |\n| --- | --- | --- |')
  })

  test('Given 表格已经写完 When 末尾没有换行符 Then 内容原样返回', () => {
    const markdown = '| 名称 | 说明 |\n| --- | --- |\n| 用户 | 已登录 |'
    expect(normalizeStreamingMarkdownTables(markdown)).toBe(markdown)
  })

  test('Given 文本已收束 When 末尾带换行符 Then 不做任何补全', () => {
    expect(normalizeStreamingMarkdownTables('| 名称 | 说明 |\n')).toBe('| 名称 | 说明 |\n')
  })

  test('Given 竖线出现在代码块里 When 归一化 Then 不把它当表格补全', () => {
    const inFence = '```bash\ncat a.txt\ncat | gr'
    expect(normalizeStreamingMarkdownTables(inFence)).toBe(inFence)
    const indented = '    | 名称 | 说明'
    expect(normalizeStreamingMarkdownTables(indented)).toBe(indented)
  })

  test('Given 文本里没有竖线 When 归一化 Then 原样返回', () => {
    expect(normalizeStreamingMarkdownTables('一段普通文字')).toBe('一段普通文字')
  })

  test('Given 表头单元格里有转义竖线 When 补分隔行 Then 列数按真实单元格计算', () => {
    const result = normalizeStreamingMarkdownTables('| a \\| b | c |')
    expect(result).toBe('| a \\| b | c |\n| --- | --- |')
  })

  test('Given 末尾单行本身就是分隔行 When 归一化 Then 不再重复补分隔行', () => {
    expect(normalizeStreamingMarkdownTables('| --- | --- |')).toBe('| --- | --- |')
  })

  test('Given 流式持续追加每一帧 When 逐帧归一化 Then 表格结构始终合法不跳版', () => {
    const frames = [
      '| 名称 | 说明',
      '| 名称 | 说明 |',
      '| 名称 | 说明 |\n| --- | ---',
      '| 名称 | 说明 |\n| --- | --- |\n| 用',
      '| 名称 | 说明 |\n| --- | --- |\n| 用户 | 已登',
      '| 名称 | 说明 |\n| --- | --- |\n| 用户 | 已登录 |',
    ]
    for (const frame of frames) {
      const normalized = normalizeStreamingMarkdownTables(frame)
      const rows = normalized.split('\n').filter((line) => line.trim().startsWith('|'))
      // 每一帧的表格块都至少包含表头 + 分隔行，且每行都以竖线收尾。
      expect(rows.length).toBeGreaterThanOrEqual(2)
      expect(rows.every((line) => line.trimEnd().endsWith('|'))).toBe(true)
    }
  })
})
