import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { resolveAgentFileSnapshotsDir } from './config-paths'
import { restoreFilesAfterMutation } from './agent-file-snapshot'
import { clearShellSnapshotBudgetPinsForTest, commitShellPreImage, recordShellPreImage, setShellSnapshotLimitsForTest } from './agent-shell-snapshot'

const originalConfigDir = process.env.PROMA_CONFIG_DIR
let tempRoot = ''

beforeAll(() => {
  tempRoot = mkdtempSync(join(os.tmpdir(), 'proma-dir-resume-'))
  process.env.PROMA_CONFIG_DIR = join(tempRoot, 'config')
})

afterAll(() => {
  // 预算项一旦被 setShellSnapshotLimitsForTest 钉住就不会再被 settings 预算覆盖，
  // 用例跑完必须解钉，否则后面的文件会一直带着这里压到 2 的 maxDirFiles。
  clearShellSnapshotBudgetPinsForTest()
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
})

afterEach(() => {
  setShellSnapshotLimitsForTest({
    gitTimeoutMs: 3_000,
    statusTimeoutMs: 8_000,
    maxTrackedFiles: 20_000,
    maxStatusEntries: 2_000,
    maxPreBlobFiles: 2_000,
    maxTouchedFiles: 2_000,
    maxRecords: 200,
    maxDirFiles: 2_000,
    maxDirBytes: 64 * 1024 * 1024,
    dirScanTimeoutMs: 2_000,
    mtimeClockSkewMs: 2_000,
    mtimeScanTimeoutMs: 4_000,
    mtimeMaxHits: 2_000,
    mtimeMaxEntries: 200_000,
    maxPendingBytes: 512 * 1024 * 1024,
  })
})

/** 建一个 5 个子目录、每个目录一个文件的非 git 目录。 */
function makeFlatDirs(name: string): string {
  const root = join(tempRoot, name)
  mkdirSync(root, { recursive: true })
  for (let index = 1; index <= 5; index += 1) {
    const dir = join(root, `d${index}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'f.txt'), `v1-${index}\n`, 'utf-8')
  }
  return root
}

function shellRecords(sessionId: string): Array<Record<string, unknown>> {
  const file = join(resolveAgentFileSnapshotsDir(sessionId), 'manifest.jsonl')
  if (!existsFile(file)) return []
  return readFileSync(file, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
}

function existsFile(path: string): boolean {
  try {
    readFileSync(path)
    return true
  } catch {
    return false
  }
}

describe('非 git 目录部分快照的目录级续扫（L5）', () => {
  test('Given 子树超预算 When 连续三条命令在同 cwd 执行 Then 逐步补全覆盖且扫完才取消 partial', async () => {
    const sessionId = 'resume-scan-basic'
    const root = makeFlatDirs(sessionId)
    setShellSnapshotLimitsForTest({ maxDirFiles: 2 })

    const coverages: number[] = []
    for (let round = 1; round <= 3; round += 1) {
      const callId = `${sessionId}-call-${round}`
      await recordShellPreImage({ sessionId, toolCallId: callId, cwd: root })
      writeFileSync(join(root, 'd1', 'f.txt'), `round-${round}\n`, 'utf-8')
      await commitShellPreImage({ sessionId, toolCallId: callId, cwd: root, aborted: false })
      const records = shellRecords(sessionId).filter((record) => record.toolName === 'shell')
      const last = records[records.length - 1]!
      coverages.push(Object.keys((last.subtreePre ?? {}) as Record<string, unknown>).length)
      if (round < 3) {
        expect(last.partial).toBe(true)
        expect(typeof last.dirScanResumedFrom).toBe('string')
      } else {
        expect(last.partial).toBeUndefined()
        expect(last.dirScanResumedFrom).toBeUndefined()
      }
    }
    // 每轮至少多覆盖一个目录里的文件，第三轮把整棵子树补全。
    expect(coverages).toEqual([2, 4, 5])
  })

  test('Given 部分快照 When 回退 Then skipped 说明已覆盖 M/N 目录与续扫起点', async () => {
    const sessionId = 'resume-scan-note'
    const root = makeFlatDirs(sessionId)
    setShellSnapshotLimitsForTest({ maxDirFiles: 2 })

    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: root })
    writeFileSync(join(root, 'd2', 'f.txt'), '命令改过\n', 'utf-8')
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: root, aborted: false })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: root })
    const note = result.skipped.find((item) => /已覆盖 \d+\/\d+ 目录，续扫起点 /.test(item.reason))
    expect(note).toBeDefined()
    expect(note!.reason).toMatch(/续扫起点 \S+/)
  })

  test('Given 部分快照续扫 When 已覆盖到的目录里的文件被命令改掉 Then 仍按最早那份前镜像还原', async () => {
    const sessionId = 'resume-scan-restore'
    const root = makeFlatDirs(sessionId)
    setShellSnapshotLimitsForTest({ maxDirFiles: 2 })

    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: root })
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: root, aborted: false })

    // 第二条命令续扫 d3 起步，d1/d2 的前镜像沿用第一轮已扫到的那份（就是原始内容）。
    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c2`, cwd: root })
    writeFileSync(join(root, 'd1', 'f.txt'), '命令改过\n', 'utf-8')
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c2`, cwd: root, aborted: false })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: root })
    expect(result.filesChanged.some((item) => item.includes('d1'))).toBe(true)
    expect(readFileSync(join(root, 'd1', 'f.txt'), 'utf-8')).toBe('v1-1\n')
  })

  test('Given 续扫补全整棵子树 When 命令新建文件 Then 不再误判成「未知前镜像」而是判新建并可删', async () => {
    const sessionId = 'resume-scan-complete'
    const root = makeFlatDirs(sessionId)
    setShellSnapshotLimitsForTest({ maxDirFiles: 3 })

    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: root })
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: root, aborted: false })
    // 第二轮续扫把剩下的目录补齐，覆盖完整后允许按「命令新建」删掉多余文件。
    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c2`, cwd: root })
    writeFileSync(join(root, 'd1', 'extra.txt'), '命令新建\n', 'utf-8')
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c2`, cwd: root, aborted: false })

    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: root })
    expect(existsFile(join(root, 'd1', 'extra.txt'))).toBe(false)
  })
})
