import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import {
  clearRestoreJournal,
  commitFileMutation,
  recordFileMutationPreImage,
  replayRestoreJournal,
  restoreFilesAfterMutation,
  setRestoreJournalVersion,
} from './agent-file-snapshot'

const originalConfigDir = process.env.PROMA_CONFIG_DIR
let cwd: string

beforeAll(() => {
  const tempDir = mkdtempSync(join(os.tmpdir(), 'proma-repeat-rewind-'))
  cwd = join(tempDir, 'workspace')
  mkdirSync(cwd, { recursive: true })
  process.env.PROMA_CONFIG_DIR = join(tempDir, 'config')
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
  rmSync(join(cwd, '..'), { recursive: true, force: true })
})

/** 让窗口里有一条真实的 Write 快照：先写 v1，再按 tool_call 记录前镜像并写成 v2。 */
async function seedWindow(sessionId: string, target: string): Promise<void> {
  writeFileSync(target, 'v1\n', 'utf-8')
  await recordFileMutationPreImage({ sessionId, toolCallId: `write-${sessionId}`, toolName: 'write', filePath: target, cwd })
  writeFileSync(target, 'v2\n', 'utf-8')
  await commitFileMutation({ sessionId, toolCallId: `write-${sessionId}`, isError: false })
}

describe('同一窗口二次回退可重复（写记录打标记而非物理消费）', () => {
  test('Given 回退后撤销 When 再回退同一切点 Then 三次结果一致且文件状态可核对', async () => {
    const sessionId = 'repeat-rewind-basic'
    const target = join(cwd, 'repeat.txt')
    await seedWindow(sessionId, target)

    setRestoreJournalVersion(sessionId, 'undo-1')
    const first = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, rewindUndoId: 'undo-1' })
    expect(first.filesChanged).toEqual(['repeat.txt'])
    expect(first.skipped).toEqual([])
    expect(readFileSync(target, 'utf-8')).toBe('v1\n')

    // 撤销：回到回退前（v2），并清掉消费标记
    const undone = await replayRestoreJournal({ sessionId, cwd })
    expect(undone.filesChanged).toEqual(['repeat.txt'])
    expect(readFileSync(target, 'utf-8')).toBe('v2\n')

    // 再回退：不再返回「文件无变化」，结果与首次一致
    setRestoreJournalVersion(sessionId, 'undo-2')
    const second = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, rewindUndoId: 'undo-2' })
    expect(second.filesChanged).toEqual(first.filesChanged)
    expect(second.skipped).toEqual(first.skipped)
    expect(readFileSync(target, 'utf-8')).toBe('v1\n')

    // 再撤销、再回退一次，仍然一致
    await replayRestoreJournal({ sessionId, cwd })
    expect(readFileSync(target, 'utf-8')).toBe('v2\n')
    setRestoreJournalVersion(sessionId, 'undo-3')
    const third = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, rewindUndoId: 'undo-3' })
    expect(third.filesChanged).toEqual(first.filesChanged)
    expect(readFileSync(target, 'utf-8')).toBe('v1\n')
    clearRestoreJournal(sessionId)
  })

  test('Given 同一切点未撤销就再回退 When 重放该次还原 Then 不再报文件无变化', async () => {
    const sessionId = 'repeat-rewind-same-cut'
    const target = join(cwd, 'same-cut.txt')
    await seedWindow(sessionId, target)

    setRestoreJournalVersion(sessionId, 'undo-a')
    const first = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, rewindUndoId: 'undo-a' })
    expect(first.filesChanged).toEqual(['same-cut.txt'])

    // 没有撤销，直接对同一个切点再回退一次：同一切点的消费记录仍参与，不再返回空结果。
    setRestoreJournalVersion(sessionId, 'undo-b')
    const second = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, rewindUndoId: 'undo-b' })
    expect(second.filesChanged.length + second.skipped.length).toBeGreaterThan(0)
    clearRestoreJournal(sessionId)
  })

  test('Given 换个切点回退 When 该记录已被上一次回退消费 Then 不重复套用那次还原', async () => {
    const sessionId = 'repeat-rewind-other-cut'
    const target = join(cwd, 'other-cut.txt')
    await seedWindow(sessionId, target)

    setRestoreJournalVersion(sessionId, 'undo-c')
    const first = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, rewindUndoId: 'undo-c' })
    expect(first.filesChanged).toEqual(['other-cut.txt'])
    // 把文件恢复成命令后状态，模拟「窗口改动仍在磁盘上」，但换一个新的切点指纹。
    writeFileSync(target, 'v2\n', 'utf-8')
    const second = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(['other-uuid']), cwd })
    expect(second.filesChanged).toEqual([])
    clearRestoreJournal(sessionId)
  })
})
