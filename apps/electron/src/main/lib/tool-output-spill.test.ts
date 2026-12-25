/**
 * 超长工具输出落盘测试（v0.23.0）
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getToolOutputSpillDir,
  setToolOutputSpillDirForTest,
  spillOversizedToolOutput,
  TOOL_OUTPUT_SPILL_PREVIEW_CHARS,
  TOOL_OUTPUT_SPILL_THRESHOLD_CHARS,
} from './tool-output-spill'

let testDir: string

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'proma-spill-'))
  setToolOutputSpillDirForTest(testDir)
})

afterEach(() => {
  setToolOutputSpillDirForTest(null)
  rmSync(testDir, { recursive: true, force: true })
})

describe('工具输出落盘', () => {
  test('Given 未超阈值 When 落盘 Then 返回 null 不写文件', () => {
    const result = spillOversizedToolOutput('x'.repeat(1_000), 'MyTool')
    expect(result).toBeNull()
    expect(readdirSync(testDir)).toHaveLength(0)
  })

  test('Given 超过阈值 When 落盘 Then 写入完整内容并返回预览与路径', () => {
    const text = 'A'.repeat(TOOL_OUTPUT_SPILL_THRESHOLD_CHARS + 500)
    const result = spillOversizedToolOutput(text, 'MyTool')
    expect(result).not.toBeNull()
    expect(result!.totalChars).toBe(text.length)
    expect(result!.filePath.startsWith(testDir)).toBe(true)
    expect(result!.text.startsWith('A'.repeat(TOOL_OUTPUT_SPILL_PREVIEW_CHARS))).toBe(true)
    expect(result!.text).toContain('已转存到')
    expect(result!.text).toContain('Read 工具')
    const written = readdirSync(testDir)
    expect(written).toHaveLength(1)
  })

  test('Given 空文本 When 落盘 Then 返回 null', () => {
    expect(spillOversizedToolOutput('', 'MyTool')).toBeNull()
  })

  test('Given 特殊字符工具名 When 落盘 Then 文件名被安全化', () => {
    const result = spillOversizedToolOutput('y'.repeat(TOOL_OUTPUT_SPILL_THRESHOLD_CHARS + 10), 'bad/name\\with spaces')
    expect(result).not.toBeNull()
    const files = readdirSync(testDir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^bad_name_with_spaces-\d+-[0-9a-f]{8}\.txt$/)
  })

  test('Given 目录不存在 When 获取目录 Then 自动创建', () => {
    const nested = join(testDir, 'sub', 'outputs')
    setToolOutputSpillDirForTest(nested)
    expect(getToolOutputSpillDir()).toBe(nested)
    expect(readdirSync(nested)).toHaveLength(0)
  })
})
