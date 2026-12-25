import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

let tempHome = ''
const originalHome = process.env.HOME
const originalPromaDev = process.env.PROMA_DEV

// 只覆写 homedir，其余保持真实实现，避免影响同进程内其它测试。
mock.module('node:os', () => ({
  ...os,
  homedir: () => tempHome,
}))

const { recordCrash, readRecentCrashes } = await import('./crash-diagnostics')
const { getDiagnosticsDir } = await import('./config-paths')

function crashLogPath(): string {
  return join(getDiagnosticsDir(), 'crashes.jsonl')
}

beforeAll(() => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-crash-diagnostics-'))
  process.env.HOME = tempHome
  process.env.PROMA_DEV = '0'
})

afterAll(() => {
  if (originalHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = originalHome
  }
  if (originalPromaDev === undefined) {
    delete process.env.PROMA_DEV
  } else {
    process.env.PROMA_DEV = originalPromaDev
  }
  if (tempHome) rmSync(tempHome, { recursive: true, force: true })
})

describe('崩溃诊断记录', () => {
  test('Given 尚无崩溃日志 When 读取最近崩溃 Then 返回空数组', () => {
    expect(readRecentCrashes(10)).toEqual([])
    expect(existsSync(crashLogPath())).toBe(false)
  })

  test('Given 应用运行中 When 记录未捕获异常 Then 落盘并可读回堆栈与时间', () => {
    recordCrash('uncaught-exception', 'TypeError: boom\n    at foo (a.ts:1:1)')

    expect(existsSync(crashLogPath())).toBe(true)
    const records = readRecentCrashes(10)
    expect(records).toHaveLength(1)
    expect(records[0]?.kind).toBe('uncaught-exception')
    expect(records[0]?.message).toContain('TypeError: boom')
    expect(typeof records[0]?.version).toBe('string')
    expect(records[0]?.version.length).toBeGreaterThan(0)
    expect(new Date(records[0]!.at).getTime()).not.toBeNaN()
  })

  test('Given 已有多条崩溃 When 继续记录 Then 新记录排在最前且受 limit 约束', () => {
    recordCrash('render-process-gone', '渲染进程异常退出：crashed（exitCode=139）', { reason: 'crashed', exitCode: 139 })
    recordCrash('child-process-gone', '子进程异常退出：gpu crashed', { type: 'gpu' })

    const latest = readRecentCrashes(1)
    expect(latest).toHaveLength(1)
    expect(latest[0]?.kind).toBe('child-process-gone')
    expect(latest[0]?.details).toMatchObject({ type: 'gpu' })

    const all = readRecentCrashes(10)
    expect(all.length).toBeGreaterThanOrEqual(3)
    expect(all.map((record) => record.kind)).toEqual([
      'child-process-gone',
      'render-process-gone',
      'uncaught-exception',
    ])
  })

  test('Given 超长堆栈 When 记录崩溃 Then 消息被截断到上限', () => {
    recordCrash('unhandled-rejection', 'x'.repeat(5000))

    const records = readRecentCrashes(1)
    expect(records[0]?.kind).toBe('unhandled-rejection')
    expect(records[0]?.message.length).toBeLessThanOrEqual(2000)
  })

  test('Given 崩溃日志已落盘 When 检查文件内容 Then 为逐行 JSON', () => {
    const content = readFileSync(crashLogPath(), 'utf-8')
    const lines = content.split('\n').filter((line) => line.trim().length > 0)
    expect(lines.length).toBeGreaterThanOrEqual(4)
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow()
    }
  })
})
