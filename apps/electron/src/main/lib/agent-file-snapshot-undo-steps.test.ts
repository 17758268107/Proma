import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { resolveAgentFileSnapshotsDir } from './config-paths'
import {
  clearRestoreJournal,
  commitFileMutation,
  recordFileMutationPreImage,
  replayRestoreJournal,
  restoreFilesAfterMutation,
  restoreJournalAvailableSteps,
  setRestoreJournalVersion,
} from './agent-file-snapshot'

const originalConfigDir = process.env.PROMA_CONFIG_DIR
let tempRoot = ''
let cwd = ''

beforeAll(() => {
  tempRoot = mkdtempSync(join(os.tmpdir(), 'proma-undo-steps-'))
  cwd = join(tempRoot, 'workspace')
  mkdirSync(cwd, { recursive: true })
  process.env.PROMA_CONFIG_DIR = join(tempRoot, 'config')
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
})

const journalPath = (sessionId: string): string => join(resolveAgentFileSnapshotsDir(sessionId), 'restore-journal.jsonl')

/** 造一条两步窗口：v1 →(write1) v2 →(write2) v3，回退落点应当是 v1。 */
async function seedTwoStepWindow(sessionId: string, target: string): Promise<void> {
  writeFileSync(target, 'v1\n', 'utf-8')
  await recordFileMutationPreImage({ sessionId, toolCallId: `w1-${sessionId}`, toolName: 'write', filePath: target, cwd })
  writeFileSync(target, 'v2\n', 'utf-8')
  await commitFileMutation({ sessionId, toolCallId: `w1-${sessionId}`, isError: false })
  await recordFileMutationPreImage({ sessionId, toolCallId: `w2-${sessionId}`, toolName: 'write', filePath: target, cwd })
  writeFileSync(target, 'v3\n', 'utf-8')
  await commitFileMutation({ sessionId, toolCallId: `w2-${sessionId}`, isError: false })
}

async function rewind(sessionId: string, version: string): Promise<void> {
  setRestoreJournalVersion(sessionId, version)
  await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd, rewindUndoId: version })
}

describe('撤销可以回到窗口内中间步（L3）', () => {
  test('Given 窗口内两步 When 回退 Then 恢复日志逐步记录且可用中间步为 [1]', async () => {
    const sessionId = 'steps-available'
    const target = join(cwd, 'available.txt')
    await seedTwoStepWindow(sessionId, target)
    await rewind(sessionId, 'undo-av')

    expect(readFileSync(target, 'utf-8')).toBe('v1\n')
    const steps = restoreJournalAvailableSteps(sessionId)
    expect(steps).toEqual([1])
    const lines = readFileSync(journalPath(sessionId), 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    expect(lines[0].steps.map((step: { blob: string }) => step.blob)).toHaveLength(2)
    clearRestoreJournal(sessionId)
  })

  test('Given 两步窗口 When 撤销不带 toStep Then 回到回退前（保持既有行为）', async () => {
    const sessionId = 'steps-default'
    const target = join(cwd, 'default.txt')
    await seedTwoStepWindow(sessionId, target)
    await rewind(sessionId, 'undo-def')

    const undone = await replayRestoreJournal({ sessionId, cwd })
    expect(undone.filesChanged).toEqual(['default.txt'])
    expect(readFileSync(target, 'utf-8')).toBe('v3\n')
  })

  test('Given 两步窗口 When 撤销带 toStep=1 Then 只回到窗口内第一步之后（v2）', async () => {
    const sessionId = 'steps-mid'
    const target = join(cwd, 'mid.txt')
    await seedTwoStepWindow(sessionId, target)
    await rewind(sessionId, 'undo-mid')

    const stepped = await replayRestoreJournal({ sessionId, cwd, toStep: 1 })
    expect(stepped.filesChanged).toEqual(['mid.txt'])
    expect(stepped.availableSteps).toEqual([1])
    expect(readFileSync(target, 'utf-8')).toBe('v2\n')
    clearRestoreJournal(sessionId)
  })

  test('Given 两步窗口 When toStep 超出可用中间步 Then 该文件如实跳过且磁盘不动', async () => {
    const sessionId = 'steps-unknown'
    const target = join(cwd, 'unknown.txt')
    await seedTwoStepWindow(sessionId, target)
    await rewind(sessionId, 'undo-unk')

    const stepped = await replayRestoreJournal({ sessionId, cwd, toStep: 9 })
    expect(stepped.filesChanged).toEqual([])
    expect(stepped.skipped[0]?.reason).toMatch(/没有第 9 步/)
    expect(readFileSync(target, 'utf-8')).toBe('v1\n')
    clearRestoreJournal(sessionId)
  })

  test('Given 旧格式恢复日志（没有 steps 字段）When 读取并撤销 Then 不抛错且照常回到回退前', async () => {
    const sessionId = 'steps-legacy'
    const target = join(cwd, 'legacy.txt')
    await seedTwoStepWindow(sessionId, target)
    await rewind(sessionId, 'undo-legacy')

    // 把日志改写成旧格式：一文件一条、只有 blob/afterBlob，没有 steps。
    const lines = readFileSync(journalPath(sessionId), 'utf-8').split('\n').filter(Boolean).map((line) => {
      const entry = JSON.parse(line)
      delete entry.steps
      return JSON.stringify(entry)
    })
    writeFileSync(journalPath(sessionId), `${lines.join('\n')}\n`, 'utf-8')

    expect(restoreJournalAvailableSteps(sessionId)).toEqual([])
    const undone = await replayRestoreJournal({ sessionId, cwd })
    expect(undone.filesChanged).toEqual(['legacy.txt'])
    expect(readFileSync(target, 'utf-8')).toBe('v3\n')

    // 旧格式里带 toStep 也只报「没有中间步」，不抛。
    await rewind(sessionId, 'undo-legacy-2')
    writeFileSync(journalPath(sessionId), `${readFileSync(journalPath(sessionId), 'utf-8').split('\n').filter(Boolean).map((line) => {
      const entry = JSON.parse(line)
      delete entry.steps
      return JSON.stringify(entry)
    }).join('\n')}\n`, 'utf-8')
    const stepped = await replayRestoreJournal({ sessionId, cwd, toStep: 1 })
    expect(stepped.filesChanged).toEqual([])
    expect(stepped.skipped.length).toBeGreaterThan(0)
  })

  test('Given 恢复日志里的中间步 blob When 回收 Then 中间步内容确实进了 blobs/', async () => {
    const sessionId = 'steps-blob'
    const target = join(cwd, 'blob.txt')
    await seedTwoStepWindow(sessionId, target)
    await rewind(sessionId, 'undo-blob')

    const entry = JSON.parse(readFileSync(journalPath(sessionId), 'utf-8').split('\n').filter(Boolean)[0]!)
    const v2Blob = entry.steps[1].blob as string
    expect(createHash('sha1').update('v2\n').digest('hex')).toBe(v2Blob)
    expect(readFileSync(join(resolveAgentFileSnapshotsDir(sessionId), 'blobs', `${v2Blob}.bin`), 'utf-8')).toBe('v2\n')
    clearRestoreJournal(sessionId)
  })
})
