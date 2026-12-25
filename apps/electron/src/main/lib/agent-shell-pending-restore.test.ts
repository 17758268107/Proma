import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { commitFileMutation, recordFileMutationPreImage, restoreFilesAfterMutation } from './agent-file-snapshot'
import {
  clearShellSnapshotBudgetPinsForTest,
  clearTrackedCountCacheForTest,
  commitShellPreImage,
  loadPendingPreImageRefs,
  recordShellPreImage,
  restorePendingPreImage,
  setShellSnapshotLimitsForTest,
} from './agent-shell-snapshot'
import { updateSettings } from './settings-service'

const originalConfigDir = process.env.PROMA_CONFIG_DIR
let tempRoot = ''

const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

if (!gitAvailable) {
  console.warn('[agent-shell-pending-restore.test] 未检测到 git，可执行文件缺失，用例空跑')
}

beforeAll(() => {
  tempRoot = mkdtempSync(join(os.tmpdir(), 'proma-pending-restore-'))
  process.env.PROMA_CONFIG_DIR = join(tempRoot, 'config')
})

afterAll(() => {
  // 这里钉住的预算项必须随文件结束解除，否则后面文件的 settings 预算会被无视。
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
  clearTrackedCountCacheForTest()
  updateSettings({ agentShellSnapshotRoots: [], agentRewindRestoreDirty: false })
})

function git(args: string[], cwd: string): string {
  return execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function makeRepo(name: string, files: Record<string, string>): string {
  const repo = join(tempRoot, name)
  mkdirSync(repo, { recursive: true })
  git(['init', '-b', 'main'], repo)
  for (const [path, content] of Object.entries(files)) {
    const target = join(repo, path)
    mkdirSync(dirnameOf(target), { recursive: true })
    writeFileSync(target, content, 'utf-8')
  }
  git(['add', '--', ...Object.keys(files)], repo)
  git(['commit', '-m', 'init'], repo)
  return repo
}

function dirnameOf(target: string): string {
  return target.slice(0, Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\')))
}

const suite = gitAvailable ? describe : describe.skip

suite('pending 前镜像自助取回（L2）', () => {
  /** 造一条「命令前已脏」的记录：手工把文件改脏 → 命令再改一次。 */
  async function seedDirtyCommand(sessionId: string, repo: string, dirty: string, after: string): Promise<string> {
    const target = join(repo, 'a.txt')
    writeFileSync(target, dirty, 'utf-8')
    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-call`, cwd: repo })
    writeFileSync(target, after, 'utf-8')
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-call`, cwd: repo, aborted: false })
    return target
  }

  test('Given 命令前已脏的文件 When 回退 Then skipped 带上 pending 绝对路径', async () => {
    const sessionId = 'pending-skip-note'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })
    await seedDirtyCommand(sessionId, repo, '我的手工改动\n', '命令改过\n')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    const item = result.skipped.find((entry) => entry.filePath === 'a.txt')
    expect(item).toBeDefined()
    // 这条 skipped 必须给出可直接打开的 pending 绝对路径，而不是只说「已另存」。
    expect(item!.reason).toMatch(/[A-Za-z]:\\[^\s]*pending\\/)
  })

  test('Given 未恢复条目带 pending 路径 When restorePendingPreImage Then 写回命令前的内容并返回落盘路径', async () => {
    const sessionId = 'pending-restore-basic'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })
    const target = await seedDirtyCommand(sessionId, repo, '我的手工改动\n', '命令改过\n')

    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    // 保守不覆回：磁盘仍停在命令后状态。
    expect(readFileSync(target, 'utf-8')).toBe('命令改过\n')

    const restored = restorePendingPreImage(sessionId, target)
    expect(restored.restoredPath).toBe(target)
    expect(readFileSync(target, 'utf-8')).toBe('我的手工改动\n')
  })

  test('Given 取回成功 When 再查 pending 索引 Then 该副本已被消费掉且不重复取回', async () => {
    const sessionId = 'pending-restore-once'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })
    const target = await seedDirtyCommand(sessionId, repo, '我的手工改动\n', '命令改过\n')
    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    expect(loadPendingPreImageRefs(sessionId).length).toBe(1)

    restorePendingPreImage(sessionId, target)
    expect(loadPendingPreImageRefs(sessionId).length).toBe(0)
    expect(() => restorePendingPreImage(sessionId, target)).toThrow()
  })

  test('Given 该路径没有待取回副本 When restorePendingPreImage Then 明确报错而不是静默成功', async () => {
    const sessionId = 'pending-restore-missing'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })
    expect(() => restorePendingPreImage(sessionId, join(repo, 'nope.txt'))).toThrow(/没有待取回的前镜像/)
  })
})
