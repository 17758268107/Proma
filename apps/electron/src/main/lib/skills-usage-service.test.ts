/**
 * 技能使用统计测试（v0.22.28）
 *
 * 覆盖：首次记录、重复累加、跨工作区隔离、缺失文件返回空、
 * 落盘与重读、30 天未使用判定。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  flushSkillsUsage,
  getSkillsUsage,
  isSkillUnusedForThirtyDays,
  recordSkillUsage,
  setSkillsUsagePathForTest,
  UNUSED_SKILL_THRESHOLD_MS,
} from './skills-usage-service'

const tempDirs: string[] = []

function useTempUsageFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-skills-usage-'))
  tempDirs.push(dir)
  const file = join(dir, 'skills-usage.json')
  setSkillsUsagePathForTest(file)
  return file
}

afterEach((): void => {
  setSkillsUsagePathForTest(null)
  for (const dir of tempDirs.splice(0)) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
})

describe('技能使用统计', () => {
  test('Given 无记录文件 When 读取 Then 返回空对象', () => {
    useTempUsageFile()
    expect(getSkillsUsage('ws-1')).toEqual({})
  })

  test('Given 首次使用 When 记录 Then 次数为 1 且时间为当前', () => {
    useTempUsageFile()
    const before = Date.now()
    recordSkillUsage('ws-1', 'docx')
    const record = getSkillsUsage('ws-1').docx
    expect(record?.useCount).toBe(1)
    expect(record!.lastUsedAt).toBeGreaterThanOrEqual(before)
  })

  test('Given 重复使用同一技能 When 记录 Then 次数累加且只保留最近时间', () => {
    useTempUsageFile()
    recordSkillUsage('ws-1', 'docx')
    recordSkillUsage('ws-1', 'docx')
    recordSkillUsage('ws-1', 'docx')
    const record = getSkillsUsage('ws-1').docx
    expect(record?.useCount).toBe(3)
  })

  test('Given 同一会话重复加载同一技能 When 记录 Then 会话数只累加一次', () => {
    useTempUsageFile()
    recordSkillUsage('ws-1', 'docx', 'session-1')
    recordSkillUsage('ws-1', 'docx', 'session-1')
    recordSkillUsage('ws-1', 'docx', 'session-2')
    const record = getSkillsUsage('ws-1').docx
    expect(record?.sessionCount).toBe(2)
    expect(record?.useCount).toBe(2)
  })

  test('Given 旧记录无 sessionCount When 记录 Then 回退按 useCount 累加会话数', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proma-skills-usage-'))
    tempDirs.push(dir)
    const file = join(dir, 'skills-usage.json')
    // 模拟旧版本落盘记录：只有 lastUsedAt 与 useCount，无 sessionCount/sessionIds
    writeFileSync(file, JSON.stringify({ 'ws-1': { docx: { lastUsedAt: 1_700_000_000_000, useCount: 1 } } }))
    setSkillsUsagePathForTest(file)
    recordSkillUsage('ws-1', 'docx', 'session-1')
    const record = getSkillsUsage('ws-1').docx
    expect(record?.sessionCount).toBe(2)
    expect(record?.useCount).toBe(2)
  })

  test('Given 两个工作区 When 记录 Then 使用表互不影响', () => {
    useTempUsageFile()
    recordSkillUsage('ws-1', 'docx')
    recordSkillUsage('ws-2', 'pdf')
    expect(Object.keys(getSkillsUsage('ws-1'))).toEqual(['docx'])
    expect(Object.keys(getSkillsUsage('ws-2'))).toEqual(['pdf'])
  })

  test('Given 记录后 When 落盘并重读 Then 数据一致', () => {
    const file = useTempUsageFile()
    recordSkillUsage('ws-1', 'docx')
    recordSkillUsage('ws-1', 'pptx')
    flushSkillsUsage()
    expect(existsSync(file)).toBe(true)
    // 清空内存缓存，强制从磁盘重读
    setSkillsUsagePathForTest(file)
    const usage = getSkillsUsage('ws-1')
    expect(usage.docx?.useCount).toBe(1)
    expect(usage.pptx?.useCount).toBe(1)
  })

  test('Given 空白标识 When 记录 Then 忽略不写入', () => {
    const file = useTempUsageFile()
    recordSkillUsage('', 'docx')
    recordSkillUsage('ws-1', '  ')
    flushSkillsUsage()
    expect(getSkillsUsage('ws-1')).toEqual({})
  })
})

describe('30 天未使用判定', () => {
  const now = 1_700_000_000_000

  test('Given 从未记录 When 判定 Then 视为未使用', () => {
    expect(isSkillUnusedForThirtyDays(undefined, now)).toBe(true)
  })

  test('Given 最近 29 天用过 When 判定 Then 不算闲置', () => {
    expect(isSkillUnusedForThirtyDays({ lastUsedAt: now - 29 * 24 * 60 * 60 * 1000, useCount: 3 }, now)).toBe(false)
  })

  test('Given 恰好 30 天未用 When 判定 Then 算闲置', () => {
    expect(isSkillUnusedForThirtyDays({ lastUsedAt: now - UNUSED_SKILL_THRESHOLD_MS, useCount: 1 }, now)).toBe(true)
  })

  test('Given 半年未用 When 判定 Then 算闲置', () => {
    expect(isSkillUnusedForThirtyDays({ lastUsedAt: now - 180 * 24 * 60 * 60 * 1000, useCount: 9 }, now)).toBe(true)
  })
})
