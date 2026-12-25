import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendComputerUseAudit,
  computeComputerUseTextFingerprint,
  readComputerUseAuditTail,
} from './audit'

describe('Computer Use 文本指纹（v0.21.25 对齐）', () => {
  test('指纹为 8 位十六进制且对同一文本稳定', () => {
    // Given 同一段文本
    const text = '你好 Proma'
    // When 计算两次
    const first = computeComputerUseTextFingerprint(text)
    const second = computeComputerUseTextFingerprint(text)
    // Then 结果一致且形如 8 位 hex
    expect(first).toBe(second)
    expect(first).toMatch(/^[0-9a-f]{8}$/)
  })

  test('不同文本得到不同指纹，且无法从指纹还原内容', () => {
    // Given 两段只差一个字符的文本
    const a = computeComputerUseTextFingerprint('abc')
    const b = computeComputerUseTextFingerprint('abd')
    // When 比较
    // Then 不同，且都不包含原文
    expect(a).not.toBe(b)
    expect(a).not.toContain('abc')
  })
})

describe('Computer Use 审计落盘（v0.21.25 对齐）', () => {
  test('每条记录写成一行 JSONL 且不含明文', () => {
    // Given 注入的假写入器
    const lines: string[] = []
    // When 记录一次输入文本动作
    const record = appendComputerUseAudit(
      {
        action: 'type_text',
        result: 'ok',
        textLength: 6,
        textFingerprint: 'abcd1234',
        sessionId: 's-1',
        ...({ text: '密码是123' } as Record<string, unknown>),
      },
      {
        filePath: '/tmp/audit.jsonl',
        append: (_filePath, line) => lines.push(line),
        nowMs: () => 1_700_000_000_000,
      },
    )
    // Then 只落一行、字段完整、不含明文
    expect(record).not.toBeNull()
    expect(lines).toHaveLength(1)
    expect(lines[0]?.endsWith('\n')).toBe(true)
    const written = lines[0] ?? ''
    expect(written).not.toContain('密码是123')
    expect(written).toContain('"textHash":"abcd1234"')
    expect(written).toContain('"textLength":6')
    expect(written).toContain('"sessionId":"s-1"')
  })

  test('写盘失败时降级为返回 null 而不抛异常', () => {
    // Given 一个总是抛错的写入器
    const result = appendComputerUseAudit(
      { action: 'click', result: 'ok', x: 1, y: 2 },
      {
        filePath: '/tmp/audit.jsonl',
        append: () => {
          throw new Error('磁盘满了')
        },
      },
    )
    // When 记录动作
    // Then 返回 null，主流程不受影响
    expect(result).toBeNull()
  })

  test('失败动作的错误原因被记录', () => {
    // Given 注入的假写入器
    const lines: string[] = []
    // When 记录一个失败的点击
    appendComputerUseAudit(
      { action: 'click', result: 'error', x: 5, y: 6, error: '驱动不可用' },
      { filePath: '/tmp/audit.jsonl', append: (_f, line) => lines.push(line) },
    )
    // Then 记录里带 error 字段
    const parsed = JSON.parse(lines[0] ?? '{}') as { result: string; error: string }
    expect(parsed.result).toBe('error')
    expect(parsed.error).toBe('驱动不可用')
  })
})

describe('Computer Use 审计读取（v0.21.25 对齐）', () => {
  test('文件不存在时返回空数组', () => {
    // Given 一个不存在的路径
    // When 读取尾部
    // Then 得到空数组
    expect(readComputerUseAuditTail(join(tmpdir(), 'proma-missing-audit.jsonl'), 5)).toEqual([])
  })

  test('读取尾部若干行并跳过损坏行', () => {
    // Given 一个包含 3 条正常记录与 1 条损坏记录的文件
    const dir = mkdtempSync(join(tmpdir(), 'proma-audit-'))
    const filePath = join(dir, 'computer-use-audit.jsonl')
    try {
      writeFileSync(
        filePath,
        [
          JSON.stringify({ time: '2026-01-01T00:00:00.000Z', action: 'click', result: 'ok', x: 1, y: 1 }),
          '这不是 JSON',
          JSON.stringify({ time: '2026-01-01T00:00:01.000Z', action: 'type_text', result: 'ok', textLength: 3, textHash: 'aaaa1111' }),
          JSON.stringify({ time: '2026-01-01T00:00:02.000Z', action: 'screenshot', result: 'ok' }),
          '',
        ].join('\n'),
        'utf-8',
      )
      // When 读取尾部 2 条
      const tail = readComputerUseAuditTail(filePath, 2)
      // Then 得到最后两条合法记录
      expect(tail.map((record) => record.action)).toEqual(['type_text', 'screenshot'])
      // When 读取全部
      const all = readComputerUseAuditTail(filePath, 10)
      // Then 损坏行被跳过，只剩 3 条
      expect(all).toHaveLength(3)
      expect(all.some((record) => !('text' in record))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
