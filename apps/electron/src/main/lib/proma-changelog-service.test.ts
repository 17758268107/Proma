import { describe, expect, mock, test } from 'bun:test'
import { listPromaChangelog } from './proma-changelog-service'

/** 构造一个 JSON 响应 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** 在 fetch 桩环境下执行断言，结束后恢复原实现 */
async function withFetchStub<T>(
  handler: (input: unknown, init?: unknown) => Promise<Response>,
  run: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = mock(handler) as unknown as typeof fetch
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

describe('Proma 公开更新日志服务', () => {
  test('Given 接口正常返回 When 拉取更新日志 Then 条目与下一页游标原样透出', async () => {
    await withFetchStub(
      async () => jsonResponse({
        changelogs: [
          { id: 'a1', version: 'v0.23.62', title: 'Proma v0.23.62 更新', content: '# 启动画面', publishedAt: '2026-12-04T08:39:39.469' },
          { id: 'a2', version: 'v0.23.34', title: 'Proma v0.23.34 更新', content: '# 目录观察', publishedAt: '2026-11-28T03:10:00.000' },
        ],
        nextCursor: 'cursor-next',
      }),
      async () => {
        const page = await listPromaChangelog({ limit: 11 })
        expect(page.entries).toHaveLength(2)
        expect(page.entries[0]?.version).toBe('v0.23.62')
        expect(page.entries[1]?.content).toBe('# 目录观察')
        expect(page.nextCursor).toBe('cursor-next')
      },
    )
  })

  test('Given 条目缺少正文或关键字段 When 拉取更新日志 Then 跳过该条并补齐默认标题', async () => {
    await withFetchStub(
      async () => jsonResponse({
        changelogs: [
          { id: 'b1', version: 'v0.9.9', content: '', publishedAt: '2026-01-01T00:00:00.000' },
          { id: 'b2', version: 'v0.9.8' },
          { id: 'b3', version: 'v0.9.7', content: '# 有效条目' },
        ],
        nextCursor: null,
      }),
      async () => {
        const page = await listPromaChangelog({ limit: 12 })
        expect(page.entries).toHaveLength(1)
        expect(page.entries[0]?.id).toBe('b3')
        expect(page.entries[0]?.title).toBe('v0.9.7 更新')
        expect(page.entries[0]?.publishedAt).toBe('')
        expect(page.nextCursor).toBeNull()
      },
    )
  })

  test('Given changelogs 不是数组 When 拉取更新日志 Then 返回空列表而不是抛错', async () => {
    await withFetchStub(
      async () => jsonResponse({ changelogs: { unexpected: true }, nextCursor: 42 }),
      async () => {
        const page = await listPromaChangelog({ limit: 13 })
        expect(page.entries).toEqual([])
        expect(page.nextCursor).toBeNull()
      },
    )
  })

  test('Given 接口返回 500 When 拉取更新日志 Then 抛出中文错误', async () => {
    await withFetchStub(
      async () => jsonResponse({ message: 'boom' }, 500),
      async () => {
        let caught: unknown = null
        try {
          await listPromaChangelog({ limit: 13, cursor: 'page-2' })
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(Error)
        expect((caught as Error).message).toContain('获取更新日志失败：HTTP 500')
      },
    )
  })

  test('Given 同一分页已缓存 When 再次拉取 Then 不重复请求接口', async () => {
    let calls = 0
    await withFetchStub(
      async () => {
        calls++
        return jsonResponse({ changelogs: [{ id: 'c1', version: 'v0.8.8', content: '# 缓存' }], nextCursor: null })
      },
      async () => {
        const first = await listPromaChangelog({ limit: 14 })
        const second = await listPromaChangelog({ limit: 14 })
        expect(first.entries).toHaveLength(1)
        expect(second.entries).toHaveLength(1)
        expect(calls).toBe(1)
      },
    )
  })
})
