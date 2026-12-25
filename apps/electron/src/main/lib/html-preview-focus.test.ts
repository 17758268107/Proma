import { describe, expect, test } from 'bun:test'
import {
  HTML_PREVIEW_FOCUS_TTL_MS,
  buildHtmlPreviewFocusContext,
  clearHtmlPreviewFocus,
  getHtmlPreviewFocus,
  normalizeHtmlPreviewPath,
  pruneExpiredHtmlPreviewFocuses,
  readHtmlPreviewFocusSnapshot,
  setHtmlPreviewFocus,
  touchHtmlPreviewFocus,
} from './html-preview-focus'

const SITE_FILE = 'D:/project/site/index.html'

describe('HTML 预览聚焦记录（v0.23.18）', () => {
  test('Given 右侧刚打开一个 HTML 预览 When 上报聚焦 Then 按会话记录规范化路径与有效期', () => {
    const now = Date.now()
    const ok = setHtmlPreviewFocus('session-set-1', {
      filePath: SITE_FILE,
      previewUrl: 'proma-file://token/index.html',
      sequence: 1,
    }, now)
    expect(ok).toBe(true)
    const record = getHtmlPreviewFocus('session-set-1', now + 1000)
    expect(record?.filePath).toBe(normalizeHtmlPreviewPath(SITE_FILE))
    expect(record?.previewUrl).toBe('proma-file://token/index.html')
    expect(record?.expiresAt).toBe(now + HTML_PREVIEW_FOCUS_TTL_MS)
  })

  test('Given 会话 A 已记录聚焦 When 读取从未上报的会话 B Then 返回 null，不会跨会话串台', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-isolation-a', { filePath: SITE_FILE, sequence: 1 }, now)
    expect(getHtmlPreviewFocus('session-isolation-b', now + 1)).toBe(null)
  })

  test('Given 已经记录过序号 5 的聚焦 When 上报序号 3 的旧消息 Then 拒绝写入并保留当前记录', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-stale-1', { filePath: SITE_FILE, sequence: 5 }, now)
    const accepted = setHtmlPreviewFocus('session-stale-1', { filePath: 'D:/project/site/older.html', sequence: 3 }, now + 1)
    expect(accepted).toBe(false)
    expect(getHtmlPreviewFocus('session-stale-1', now + 2)?.filePath).toBe(normalizeHtmlPreviewPath(SITE_FILE))
  })

  test('Given 上报缺少合法路径或序号 When 写入聚焦 Then 拒绝并返回 false', () => {
    const now = Date.now()
    expect(setHtmlPreviewFocus('session-invalid-1', { filePath: '   ', sequence: 1 }, now)).toBe(false)
    expect(setHtmlPreviewFocus('session-invalid-1', { filePath: SITE_FILE, sequence: -2 }, now)).toBe(false)
    expect(setHtmlPreviewFocus('session-invalid-1', { filePath: SITE_FILE, sequence: Number.NaN }, now)).toBe(false)
    expect(getHtmlPreviewFocus('session-invalid-1', now)).toBe(null)
  })

  test('Given 预览聚焦已超过有效期 When 再次读取 Then 记录被清理并返回 null', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-expire-1', { filePath: SITE_FILE, sequence: 10 }, now)
    expect(getHtmlPreviewFocus('session-expire-1', now + HTML_PREVIEW_FOCUS_TTL_MS + 1)).toBe(null)
    expect(getHtmlPreviewFocus('session-expire-1', now + HTML_PREVIEW_FOCUS_TTL_MS + 2)).toBe(null)
  })

  test('Given 一个会话过期、另一个仍然新鲜 When 统一清理过期记录 Then 只移除过期的那条', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-prune-fresh', { filePath: SITE_FILE, sequence: 20 }, now)
    setHtmlPreviewFocus('session-prune-stale', { filePath: 'D:/project/site/stale.html', sequence: 20 }, now - HTML_PREVIEW_FOCUS_TTL_MS - 5)
    expect(pruneExpiredHtmlPreviewFocuses(now)).toBe(1)
    expect(getHtmlPreviewFocus('session-prune-fresh', now)).not.toBe(null)
    expect(getHtmlPreviewFocus('session-prune-stale', now)).toBe(null)
  })

  test('Given 用户切走了预览但旧组件的清理晚到 When 清理附带不匹配的路径 Then 新预览的聚焦不被误伤', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-clear-guard-1', { filePath: 'D:/project/site/new.html', sequence: 4 }, now)
    expect(clearHtmlPreviewFocus('session-clear-guard-1', { filePath: 'D:/project/site/old.html' })).toBe(false)
    expect(getHtmlPreviewFocus('session-clear-guard-1', now + 1)?.filePath).toBe(normalizeHtmlPreviewPath('D:/project/site/new.html'))
    expect(clearHtmlPreviewFocus('session-clear-guard-1', { filePath: 'D:/project/site/new.html' })).toBe(true)
    expect(getHtmlPreviewFocus('session-clear-guard-1', now + 2)).toBe(null)
  })

  test('Given 记录的序号比清理条件更新 When 按旧序号清理 Then 保留记录', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-clear-guard-2', { filePath: SITE_FILE, sequence: 9 }, now)
    expect(clearHtmlPreviewFocus('session-clear-guard-2', { sequence: 6 })).toBe(false)
    expect(getHtmlPreviewFocus('session-clear-guard-2', now + 1)).not.toBe(null)
  })

  test('Given 页面已经在本会话受管浏览器标签中打开 When 读取聚焦快照 Then 快照带上该标签 ID', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-snapshot-1', { filePath: SITE_FILE, sequence: 1 }, now)
    const snapshot = readHtmlPreviewFocusSnapshot('session-snapshot-1', () => 'tab-42', now + 1)
    expect(snapshot?.tabId).toBe('tab-42')
    expect(snapshot?.filePath).toBe(normalizeHtmlPreviewPath(SITE_FILE))
  })

  test('Given 标签查询抛错或没有匹配标签 When 读取聚焦快照 Then 降级为无标签而不是崩溃', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-snapshot-2', { filePath: SITE_FILE, sequence: 1 }, now)
    expect(readHtmlPreviewFocusSnapshot('session-snapshot-2', () => { throw new Error('浏览器不可用') }, now + 1)?.tabId).toBe(null)
    expect(readHtmlPreviewFocusSnapshot('session-snapshot-2', () => null, now + 1)?.tabId).toBe(null)
    expect(readHtmlPreviewFocusSnapshot('session-snapshot-2', undefined, now + 1)?.tabId).toBe(null)
  })

  test('Given 聚焦预览仍在展示 When 旧预览卸载并延长其有效期 Then 同文件记录被续期，其他文件不受影响', () => {
    const now = Date.now()
    setHtmlPreviewFocus('session-touch-1', { filePath: SITE_FILE, sequence: 1 }, now)
    expect(touchHtmlPreviewFocus('session-touch-1', 'D:\\project\\site\\index.html', now + 60_000)).toBe(true)
    expect(getHtmlPreviewFocus('session-touch-1', now + 60_000)?.expiresAt).toBe(now + 60_000 + HTML_PREVIEW_FOCUS_TTL_MS)
    expect(touchHtmlPreviewFocus('session-touch-1', 'D:/project/site/other.html', now + 61_000)).toBe(false)
  })

  test('Given 不同来源的路径写法 When 规范化预览路径 Then 分隔符、盘符大小写与尾斜杠都被统一', () => {
    expect(normalizeHtmlPreviewPath('D:\\Project\\site\\index.html')).toBe('d:/project/site/index.html')
    expect(normalizeHtmlPreviewPath('D:/project/site/index.html/')).toBe('d:/project/site/index.html')
    expect(normalizeHtmlPreviewPath('/srv/site/Index.html')).toBe('/srv/site/Index.html')
    expect(normalizeHtmlPreviewPath('site/index.html')).toBe('site/index.html')
    expect(normalizeHtmlPreviewPath('')).toBe('')
  })

  test('Given 用户让 Agent 检查聚焦页面 When 生成注入文本且已有可复用标签 Then 文本指向该标签并禁止另开一份', () => {
    const context = buildHtmlPreviewFocusContext({
      filePath: '/srv/site/index.html',
      previewUrl: 'proma-file://token/index.html',
      tabId: 'tab-7',
      updatedAt: 1,
      expiresAt: 2,
    })
    expect(context).toContain('<html_preview_context>')
    expect(context).toContain('/srv/site/index.html')
    expect(context).toContain('tab-7')
    expect(context).toContain('不要为同一个文件再新建标签')
    expect(context).not.toContain('BrowserPreviewOpen')
  })

  test('Given 聚焦预览还没有对应的浏览器标签 When 生成注入文本 Then 指导 Agent 先用 BrowserPreviewOpen 打开同一文件', () => {
    const context = buildHtmlPreviewFocusContext({
      filePath: '/srv/site/index.html',
      previewUrl: '',
      tabId: null,
      updatedAt: 1,
      expiresAt: 2,
    })
    expect(context).toContain('尚未在受管浏览器标签中打开')
    expect(context).toContain('BrowserPreviewOpen')
  })

  test('Given 没有聚焦预览或路径含 XML 特殊字符 When 生成注入文本 Then 分别返回空串并转义路径', () => {
    expect(buildHtmlPreviewFocusContext(null)).toBe('')
    const context = buildHtmlPreviewFocusContext({
      filePath: '/srv/<script>alert(1)</script>.html',
      previewUrl: '',
      tabId: 'tab-<x>',
      updatedAt: 1,
      expiresAt: 2,
    })
    expect(context).toContain('&lt;script&gt;')
    expect(context).toContain('tab-&lt;x&gt;')
    expect(context).not.toContain('<script>')
  })
})
