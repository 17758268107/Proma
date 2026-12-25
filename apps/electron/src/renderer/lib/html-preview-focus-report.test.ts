import { describe, expect, test } from 'bun:test'
import {
  isHtmlPreviewFocused,
  nextHtmlPreviewFocusSequence,
  resetHtmlPreviewFocusSequenceForTest,
  resolveHtmlPreviewFocusPath,
} from './html-preview-focus-report'

describe('HTML 预览聚焦上报（渲染层，v0.23.18）', () => {
  test('Given 同一毫秒内连续两次上报 When 生成聚焦序号 Then 序号仍然严格递增', () => {
    resetHtmlPreviewFocusSequenceForTest()
    const now = 1_700_000_000_000
    const first = nextHtmlPreviewFocusSequence(now)
    const second = nextHtmlPreviewFocusSequence(now)
    const third = nextHtmlPreviewFocusSequence(now)
    expect(first).toBe(now)
    expect(second).toBe(now + 1)
    expect(third).toBe(now + 2)
  })

  test('Given 时钟已经向前走 When 再次上报 Then 序号直接锚定到新的时间而不是逐个累加', () => {
    resetHtmlPreviewFocusSequenceForTest()
    expect(nextHtmlPreviewFocusSequence(1_700_000_000_000)).toBe(1_700_000_000_000)
    expect(nextHtmlPreviewFocusSequence(1_700_000_010_000)).toBe(1_700_000_010_000)
  })

  test('Given 渲染进程重载后时钟回退 When 继续上报 Then 序号不会倒退导致主进程判为旧消息', () => {
    resetHtmlPreviewFocusSequenceForTest()
    expect(nextHtmlPreviewFocusSequence(1_700_000_010_000)).toBe(1_700_000_010_000)
    expect(nextHtmlPreviewFocusSequence(1_700_000_000_000)).toBe(1_700_000_010_001)
  })

  test('Given 右侧正在呈现渲染后的 HTML 页面 When 判断是否聚焦 Then 认定为聚焦预览', () => {
    expect(isHtmlPreviewFocused({ previewOnly: true, isHtml: true, htmlSourceMode: false, htmlPreviewUrl: 'proma-file://t/index.html' })).toBe(true)
  })

  test('Given 预览切到源码模式或资源加载失败 When 判断是否聚焦 Then 都不算聚焦预览', () => {
    expect(isHtmlPreviewFocused({ previewOnly: true, isHtml: true, htmlSourceMode: true, htmlPreviewUrl: 'proma-file://t/index.html' })).toBe(false)
    expect(isHtmlPreviewFocused({ previewOnly: true, isHtml: true, htmlSourceMode: false, htmlPreviewUrl: '' })).toBe(false)
  })

  test('Given 非纯预览的 diff 视图或其他文件类型 When 判断是否聚焦 Then 不上报页面焦点', () => {
    expect(isHtmlPreviewFocused({ previewOnly: false, isHtml: true, htmlSourceMode: false, htmlPreviewUrl: 'proma-file://t/index.html' })).toBe(false)
    expect(isHtmlPreviewFocused({ previewOnly: true, isHtml: false, htmlSourceMode: false, htmlPreviewUrl: 'proma-file://t/index.md' })).toBe(false)
  })

  test('Given 主进程已解析出绝对路径 When 决定上报哪个路径 Then 优先使用解析结果，否则退回原始路径', () => {
    expect(resolveHtmlPreviewFocusPath('D:/project/site/index.html', 'index.html')).toBe('D:/project/site/index.html')
    expect(resolveHtmlPreviewFocusPath('   ', 'index.html')).toBe('index.html')
  })
})
