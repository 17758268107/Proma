/**
 * 会话连续改动流分组逻辑测试（v0.22.28）
 */

import { describe, expect, test } from 'bun:test'
import {
  buildChangeStream,
  CHANGE_STREAM_GAP_THRESHOLD_MS,
  formatChangeGap,
  formatChangeStreamTime,
  shouldShowGap,
} from './session-change-stream'
import type { SessionFileChange } from '@/lib/session-file-changes'

function change(path: string, runId: string, updatedAt: number, kind: SessionFileChange['kind'] = 'edited'): SessionFileChange {
  return { path, runId, updatedAt, kind }
}

describe('连续改动流分组', () => {
  test('Given 多轮改动 When 分组 Then 当前轮次在最前，其余按时间倒序', () => {
    const changes = [
      change('a.md', 'run-1', 1000),
      change('b.md', 'run-2', 5000),
      change('c.md', 'run-3', 3000),
    ]
    const model = buildChangeStream(changes, 'run-3')
    expect(model.current?.runId).toBe('run-3')
    expect(model.earlier.map((turn) => turn.runId)).toEqual(['run-2', 'run-1'])
    expect(model.totalFileCount).toBe(3)
  })

  test('Given 同一轮多个文件 When 分组 Then 轮内按最后改动时间倒序', () => {
    const model = buildChangeStream([
      change('old.md', 'run-1', 1000),
      change('new.md', 'run-1', 9000),
    ], 'run-1')
    expect(model.current?.files.map((file) => file.path)).toEqual(['new.md', 'old.md'])
    expect(model.current?.updatedAt).toBe(9000)
  })

  test('Given 无当前轮次 When 分组 Then 全部进入更早轮次且 current 为 null', () => {
    const model = buildChangeStream([change('a.md', 'run-1', 1000)], undefined)
    expect(model.current).toBeNull()
    expect(model.earlier).toHaveLength(1)
    expect(model.earlierFileCount).toBe(1)
  })

  test('Given 历史改动无 runId When 分组 Then 归入空 runId 轮次', () => {
    const model = buildChangeStream([change('legacy.md', '', 1000)], 'run-9')
    expect(model.earlier[0]?.runId).toBe('')
    expect(model.earlier[0]?.files[0]?.path).toBe('legacy.md')
  })

  test('Given 同一文件跨两轮修改 When 分组 Then 两轮各自保留该文件', () => {
    const model = buildChangeStream([
      change('x.md', 'run-1', 1000),
      change('x.md', 'run-2', 5000),
    ], 'run-2')
    expect(model.current?.files.map((file) => file.path)).toEqual(['x.md'])
    expect(model.earlier[0]?.files.map((file) => file.path)).toEqual(['x.md'])
    // 去重后总文件数仍是 1
    expect(model.totalFileCount).toBe(1)
  })

  test('Given 空改动 When 分组 Then 结果为空', () => {
    const model = buildChangeStream([], 'run-1')
    expect(model.current).toBeNull()
    expect(model.earlier).toEqual([])
    expect(model.totalFileCount).toBe(0)
  })
})

describe('间隔提示', () => {
  test('Given 间隔不足阈值 When 判断 Then 不显示间隔', () => {
    expect(shouldShowGap(1000, 1000 + CHANGE_STREAM_GAP_THRESHOLD_MS - 1)).toBe(false)
  })

  test('Given 间隔超过阈值 When 判断 Then 显示间隔', () => {
    expect(shouldShowGap(1000, 1000 + CHANGE_STREAM_GAP_THRESHOLD_MS)).toBe(true)
  })

  test('Given 毫秒间隔 When 格式化 Then 按分钟/小时/天给出可读文案', () => {
    expect(formatChangeGap(3 * 60 * 1000)).toBe('3 分钟')
    expect(formatChangeGap(2 * 60 * 60 * 1000)).toBe('2 小时')
    expect(formatChangeGap(3 * 24 * 60 * 60 * 1000)).toBe('3 天')
  })

  test('Given 今天/昨天/更早时间 When 格式化 Then 标签符合预期', () => {
    const now = new Date(2026, 11, 5, 15, 0, 0).getTime()
    const todayAt = new Date(2026, 11, 5, 14, 32, 0).getTime()
    const yesterdayAt = new Date(2026, 11, 4, 9, 10, 0).getTime()
    const older = new Date(2026, 10, 18, 14, 32, 0).getTime()
    expect(formatChangeStreamTime(todayAt, now)).toBe('今天 14:32')
    expect(formatChangeStreamTime(yesterdayAt, now)).toBe('昨天 09:10')
    expect(formatChangeStreamTime(older, now)).toBe('11-18 14:32')
    expect(formatChangeStreamTime(0, now)).toBe('更早')
  })
})
