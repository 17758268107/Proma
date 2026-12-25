import { describe, expect, test } from 'bun:test'
import type { HtmlPreviewFocusSnapshot } from '@proma/shared'
import { buildPreviewFileFromHtmlFocus } from './detached-workspace-restore'

function snapshot(filePath: string): HtmlPreviewFocusSnapshot {
  return { filePath, previewUrl: 'proma-file://preview/token/index.html', tabId: null, updatedAt: 1, expiresAt: 2 }
}

describe('拆窗后恢复右侧工作区的本地文件预览（v0.23.62 对齐）', () => {
  test('Given 主进程记录着正在呈现的 HTML 预览 When 独立窗口重建 Then 得到纯预览文件与父目录', () => {
    const file = buildPreviewFileFromHtmlFocus(snapshot('D:/project/site/index.html'))
    expect(file).not.toBeNull()
    expect(file?.filePath).toBe('D:/project/site/index.html')
    expect(file?.dirPath).toBe('D:/project/site')
    expect(file?.previewOnly).toBe(true)
  })

  test('Given 会话没有聚焦预览 When 独立窗口重建 Then 不生成预览，保持默认工作区', () => {
    expect(buildPreviewFileFromHtmlFocus(null)).toBeNull()
    expect(buildPreviewFileFromHtmlFocus(undefined)).toBeNull()
    expect(buildPreviewFileFromHtmlFocus(snapshot('   '))).toBeNull()
  })

  test('Given Windows 反斜杠路径 When 独立窗口重建 Then 父目录按同一分隔符切分', () => {
    const file = buildPreviewFileFromHtmlFocus(snapshot('D:\\project\\site\\index.html'))
    expect(file?.dirPath).toBe('D:\\project\\site')
  })

  test('Given 文件直接位于盘根 When 独立窗口重建 Then 不写入空父目录', () => {
    const file = buildPreviewFileFromHtmlFocus(snapshot('/index.html'))
    expect(file?.filePath).toBe('/index.html')
    expect(file?.dirPath).toBeUndefined()
  })

  test('Given 预览身份由路径与模式决定 When 同一记录重复重建 Then 生成的预览可稳定复用同一 Tab', () => {
    const first = buildPreviewFileFromHtmlFocus(snapshot('/tmp/a/b.html'))
    const second = buildPreviewFileFromHtmlFocus(snapshot('/tmp/a/b.html'))
    expect(first).toEqual(second)
  })
})
