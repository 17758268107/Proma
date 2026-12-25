import { describe, expect, test } from 'bun:test'
import { createFileResolutionCache, existsCacheKey } from './file-path-resolution'

function fakeResolved(resolvedPath: string): { url: string; resolvedPath: string } {
  return { url: 'proma-file://2/abc', resolvedPath }
}

describe('文件路径解析缓存（v0.22.0 流式闪烁修复）', () => {
  test('Given 同一路径连续解析 When 第二次解析 Then 命中缓存不重复请求主进程', async () => {
    let calls = 0
    const cache = createFileResolutionCache(async (filePath) => {
      calls++
      return fakeResolved(`C:\\proj\\${filePath}`)
    })

    const first = await cache.resolve('a.ts', ['C:\\proj'])
    const second = await cache.resolve('a.ts', ['C:\\proj'])

    expect(calls).toBe(1)
    expect(second).toEqual(first)
    expect(second.exists).toBe(true)
    expect(second.resolvedPath).toBe('C:\\proj\\a.ts')
  })

  test('Given 并发解析同一 key When 两个请求同时发出 Then 合并为一次解析', async () => {
    let calls = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const cache = createFileResolutionCache(async () => {
      calls++
      await gate
      return fakeResolved('C:\\proj\\a.ts')
    })

    const first = cache.resolve('a.ts', ['C:\\proj'])
    const second = cache.resolve('a.ts', ['C:\\proj'])
    release()
    const [firstEntry, secondEntry] = await Promise.all([first, second])

    expect(calls).toBe(1)
    expect(secondEntry).toEqual(firstEntry)
  })

  test('Given 会话、候选根或路径任一不同 When 解析 Then 不复用彼此的缓存', async () => {
    let calls = 0
    const cache = createFileResolutionCache(async () => {
      calls++
      return fakeResolved('C:\\x')
    })

    await cache.resolve('a.ts', ['C:\\p'], 's1')
    await cache.resolve('a.ts', ['C:\\p'], 's2')
    await cache.resolve('a.ts', ['C:\\q'], 's1')
    await cache.resolve('b.ts', ['C:\\p'], 's1')

    expect(calls).toBe(4)
  })

  test('Given 主进程返回 null When 解析 Then 记为不存在且不带解析路径', async () => {
    const cache = createFileResolutionCache(async () => null)

    const entry = await cache.resolve('missing.ts', ['C:\\p'])

    expect(entry.exists).toBe(false)
    expect(entry.resolvedPath).toBeUndefined()
    expect(cache.peek('missing.ts', ['C:\\p'])).toEqual({ exists: false })
  })

  test('Given 解析中途失败 When 稍后重试 Then 不保留失败结果', async () => {
    let calls = 0
    const cache = createFileResolutionCache(async () => {
      calls++
      if (calls === 1) throw new Error('IPC 中断')
      return fakeResolved('C:\\proj\\a.ts')
    })

    await expect(cache.resolve('a.ts', ['C:\\p'])).rejects.toThrow('IPC 中断')
    const entry = await cache.resolve('a.ts', ['C:\\p'])

    expect(calls).toBe(2)
    expect(entry.exists).toBe(true)
  })

  test('Given 已有缓存 When 清空 Then 下次解析重新请求', async () => {
    let calls = 0
    const cache = createFileResolutionCache(async () => {
      calls++
      return fakeResolved('C:\\x')
    })

    await cache.resolve('a.ts', ['C:\\p'])
    cache.clear()
    await cache.resolve('a.ts', ['C:\\p'])

    expect(calls).toBe(2)
  })

  test('Given 生成缓存键 When 授权上下文不同 Then 键不复用', () => {
    expect(existsCacheKey('a.ts', ['C:\\p', 'C:\\q'], 's1')).toContain('s1')
    expect(existsCacheKey('a.ts', [], undefined)).not.toBe(existsCacheKey('a.ts', ['C:\\p'], undefined))
    expect(existsCacheKey('a.ts', ['C:\\p'], 's1')).toBe(existsCacheKey('a.ts', ['C:\\p'], 's1'))
  })
})
