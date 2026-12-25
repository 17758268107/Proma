import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@proma/shared'
import { restoreFilesAfterMutation } from './agent-file-snapshot'

const originalConfigDir = process.env.PROMA_CONFIG_DIR
let cwd: string

beforeAll(() => {
  const tempDir = mkdtempSync(join(os.tmpdir(), 'proma-hw-evidence-'))
  cwd = join(tempDir, 'workspace')
  mkdirSync(cwd, { recursive: true })
  process.env.PROMA_CONFIG_DIR = join(tempDir, 'config')
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
  rmSync(join(cwd, '..'), { recursive: true, force: true })
})

/** 一次 read 调用 + 它的 tool_result（isError 与文案都可控）。 */
function readCall(id: string, path: string, isError: boolean, text: string): SDKMessage[] {
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'read', input: { path } }] } } as unknown as SDKMessage,
    {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] },
    } as unknown as SDKMessage,
  ]
}

/** 一次 Write 调用 + 成功的 tool_result。 */
function writeCall(id: string, path: string): SDKMessage[] {
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'write', input: { path, content: '新建内容\n' } }] } } as unknown as SDKMessage,
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false }] } } as unknown as SDKMessage,
  ]
}

describe('历史 Write 的新建证据（read 明确失败于文件不存在）', () => {
  test('Given Write 之前该路径的 read 明确报不存在 When 回退 Then 判定新建并删除该文件', async () => {
    const sessionId = 'hw-proven-new'
    const target = join(cwd, 'created-by-write.txt')
    const dropped = [
      ...readCall('read-1', target, true, "Error: File does not exist: D:/x/created-by-write.txt"),
      ...writeCall('write-1', target),
    ]
    writeFileSync(target, 'Write 写下的内容\n', 'utf-8')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, droppedMessages: dropped })

    expect(existsSync(target)).toBe(false)
    expect(result.filesChanged).toEqual(['created-by-write.txt（历史 Write 经读取失败证据判定为新建，已删除）'])
    expect(result.skipped).toEqual([])
  })

  test('Given Write 之前该路径的 read 成功 When 回退 Then 判为覆盖不删除并进 skipped', async () => {
    const sessionId = 'hw-read-ok'
    const target = join(cwd, 'overwritten.txt')
    const dropped = [
      ...readCall('read-2', target, false, '旧内容\n'),
      ...writeCall('write-2', target),
    ]
    writeFileSync(target, 'Write 写下的内容\n', 'utf-8')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, droppedMessages: dropped })

    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target, 'utf-8')).toBe('Write 写下的内容\n')
    expect(result.skipped.some((item) => item.filePath === 'overwritten.txt' && item.reason.includes('历史 Write 覆盖前的内容未被记录'))).toBe(true)
  })

  test('Given Write 之前该路径的 read 失败但不是「不存在」 When 回退 Then 保守不删除并进 skipped', async () => {
    const sessionId = 'hw-read-permission'
    const target = join(cwd, 'locked.txt')
    const dropped = [
      ...readCall('read-3', target, true, 'Error: EACCES: permission denied, open ' + target),
      ...writeCall('write-3', target),
    ]
    writeFileSync(target, 'Write 写下的内容\n', 'utf-8')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, droppedMessages: dropped })

    expect(existsSync(target)).toBe(true)
    expect(result.skipped.some((item) => item.filePath === 'locked.txt' && item.reason.includes('历史 Write 覆盖前的内容未被记录'))).toBe(true)
  })

  test('Given read 失败发生在 Write 之后 When 回退 Then 证据不算数，保守不删除', async () => {
    const sessionId = 'hw-read-after'
    const target = join(cwd, 'late-read.txt')
    const dropped = [
      ...writeCall('write-4', target),
      ...readCall('read-4', target, true, 'Error: File does not exist'),
    ]
    writeFileSync(target, 'Write 写下的内容\n', 'utf-8')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, droppedMessages: dropped })

    expect(existsSync(target)).toBe(true)
    expect(result.skipped.some((item) => item.filePath === 'late-read.txt' && item.reason.includes('历史 Write 覆盖前的内容未被记录'))).toBe(true)
  })
})
