import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BROWSER_SITE_MAX_SITES,
  flushBrowserSiteHistory,
  getBrowserSiteHost,
  getBrowserSiteLabel,
  listFrequentBrowserSites,
  recordBrowserSiteVisit,
  resetBrowserSiteHistoryForTest,
} from './browser-site-history'

const tempRoots: string[] = []

function createFixture(): { filePath: string } {
  const root = mkdtempSync(join(tmpdir(), 'proma-browser-sites-'))
  tempRoots.push(root)
  return { filePath: join(root, 'browser-sites.json') }
}

afterEach(() => {
  resetBrowserSiteHistoryForTest()
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('常用站点自动收录（v0.20.5 右侧工作区启动器）', () => {
  test('Given 用户浏览的网页 When 判断是否可收录 Then 只接受 http(s) 且排除本机与裸 IP', () => {
    expect(getBrowserSiteHost('https://github.com/Proma/app')).toBe('github.com')
    expect(getBrowserSiteHost('http://example.com')).toBe('example.com')
    expect(getBrowserSiteHost('proma-file://preview/token/index.html')).toBeNull()
    expect(getBrowserSiteHost('file:///D:/site/index.html')).toBeNull()
    expect(getBrowserSiteHost('http://localhost:5173/')).toBeNull()
    expect(getBrowserSiteHost('http://127.0.0.1:8080/')).toBeNull()
    expect(getBrowserSiteHost('不是地址')).toBeNull()
  })

  test('Given 用户连续访问同一站点 When 收录 Then 访问次数累加且展示名跟随最新标题', () => {
    const { filePath } = createFixture()
    recordBrowserSiteVisit('https://example.com/a', '第一篇', { filePath, now: 1000 })
    recordBrowserSiteVisit('https://example.com/b', '第二篇', { filePath, now: 2000 })

    const sites = listFrequentBrowserSites(10, { filePath })
    expect(sites.length).toBe(1)
    expect(sites[0]?.visits).toBe(2)
    expect(sites[0]?.label).toBe('第二篇')
    expect(sites[0]?.url).toBe('https://example.com/b')
    expect(sites[0]?.lastVisitedAt).toBe(2000)
  })

  test('Given 多个站点 When 列出常用站点 Then 按访问次数与最近时间排序', () => {
    const { filePath } = createFixture()
    recordBrowserSiteVisit('https://a.com/x', 'A 站', { filePath, now: 1000 })
    recordBrowserSiteVisit('https://b.com/x', 'B 站', { filePath, now: 1000 })
    recordBrowserSiteVisit('https://b.com/y', 'B 站', { filePath, now: 2000 })
    recordBrowserSiteVisit('https://c.com/x', 'C 站', { filePath, now: 5000 })

    expect(listFrequentBrowserSites(10, { filePath }).map((site) => site.host)).toEqual(['b.com', 'c.com', 'a.com'])
  })

  test('Given 已落盘的记录 When 进程重启重新读取 Then 常用站点原样恢复', () => {
    const { filePath } = createFixture()
    const now = Date.now()
    recordBrowserSiteVisit('https://github.com/Proma', 'Proma · GitHub', { filePath, now })
    expect(flushBrowserSiteHistory(filePath)).toBe(true)
    expect(existsSync(filePath)).toBe(true)

    resetBrowserSiteHistoryForTest()

    const restored = listFrequentBrowserSites(10, { filePath })
    expect(restored.length).toBe(1)
    expect(restored[0]?.host).toBe('github.com')
    expect(restored[0]?.label).toBe('Proma · GitHub')
  })

  test('Given 久未访问的站点 When 重新读取 Then 过期记录被清理不再直达', () => {
    const { filePath } = createFixture()
    const staleTime = 1_700_000_000_000
    recordBrowserSiteVisit('https://old.com/x', '旧站点', { filePath, now: staleTime })
    flushBrowserSiteHistory(filePath)
    resetBrowserSiteHistoryForTest()

    expect(listFrequentBrowserSites(10, { filePath, now: staleTime + 61 * 24 * 60 * 60 * 1000 }).length).toBe(0)
  })

  test('Given 站点数量超过收录上限 When 继续浏览新站点 Then 只保留最常访问的部分', () => {
    const { filePath } = createFixture()
    for (let index = 0; index < BROWSER_SITE_MAX_SITES + 10; index++) {
      recordBrowserSiteVisit(`https://site${index}.com/`, `站点 ${index}`, { filePath, now: 1000 + index })
    }

    const sites = listFrequentBrowserSites(BROWSER_SITE_MAX_SITES + 10, { filePath })
    expect(sites.length).toBe(BROWSER_SITE_MAX_SITES)
  })

  test('Given 页面标题缺失或过长 When 生成展示名 Then 回退主机名并截断', () => {
    expect(getBrowserSiteLabel('   ', 'example.com')).toBe('example.com')
    expect(getBrowserSiteLabel(null, 'example.com')).toBe('example.com')
    expect(getBrowserSiteLabel('标'.repeat(80), 'example.com').length).toBe(60)
  })

  test('Given 记录文件被写坏 When 读取常用站点 Then 不抛错并返回空列表', () => {
    const { filePath } = createFixture()
    writeFileSync(filePath, '{ 这不是合法的 JSON', 'utf-8')
    resetBrowserSiteHistoryForTest()

    expect(listFrequentBrowserSites(10, { filePath })).toEqual([])
    // 坏文件不影响后续正常收录与落盘。
    expect(recordBrowserSiteVisit('https://ok.com/', '恢复', { filePath, now: Date.now() })).toBe(true)
    expect(listFrequentBrowserSites(10, { filePath }).map((site) => site.host)).toEqual(['ok.com'])
  })
})
