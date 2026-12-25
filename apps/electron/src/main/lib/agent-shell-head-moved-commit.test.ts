import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import { restoreFilesAfterMutation } from './agent-file-snapshot'
import {
  clearShellSnapshotBudgetPinsForTest,
  clearTrackedCountCacheForTest,
  commitShellPreImage,
  recordShellPreImage,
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

if (!gitAvailable) console.warn('[agent-shell-head-moved-commit.test] 未检测到 git，用例空跑')

beforeAll(() => {
  tempRoot = mkdtempSync(join(os.tmpdir(), 'proma-head-moved-'))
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
    gitTimeoutMs: 8_000,
    statusTimeoutMs: 15_000,
    maxTrackedFiles: 20_000,
    maxStatusEntries: 5_000,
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
    maxHeadMovedCandidates: 2_000,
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
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf-8')
  }
  git(['add', '--', ...Object.keys(files)], repo)
  git(['commit', '-m', 'init'], repo)
  return repo
}

const suite = gitAvailable ? describe : describe.skip

suite('命令自行 git commit 也能恢复（L7）', () => {
  test('Given 命令自己 add+commit 掉改动 When 回退 Then 工作区内容回到 preHead 版本', async () => {
    const sessionId = 'headmoved-commit'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n', 'b.txt': 'v1\n' })

    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: repo })
    writeFileSync(join(repo, 'a.txt'), '命令改过\n', 'utf-8')
    git(['add', '--', '.'], repo)
    git(['commit', '-m', '命令自己提交'], repo)
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: repo, aborted: false })

    // 命令 commit 掉改动之后，前后两次 status 都是干净的，只有 ls-files 候选能看见它。
    expect(git(['status', '--porcelain'], repo).trim()).toBe('')
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    expect(readFileSync(join(repo, 'a.txt'), 'utf-8')).toBe('v1\n')
    expect(readFileSync(join(repo, 'b.txt'), 'utf-8')).toBe('v1\n')
    expect(result.filesChanged.some((item) => item.startsWith('a.txt'))).toBe(true)
    // 没被命令碰过的跟踪文件不该被写回。
    expect(result.filesChanged.some((item) => item.startsWith('b.txt'))).toBe(false)
  })

  test('Given ls-files 候选超出上限 When 回退 Then 退回 touched 集合并如实上报覆盖不全', async () => {
    const sessionId = 'headmoved-over-budget'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n', 'b.txt': 'v1\n', 'c.txt': 'v1\n' })

    setShellSnapshotLimitsForTest({ maxHeadMovedCandidates: 1 })
    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: repo })
    writeFileSync(join(repo, 'a.txt'), '命令改过\n', 'utf-8')
    git(['add', '--', '.'], repo)
    git(['commit', '-m', '命令自己提交'], repo)
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: repo, aborted: false })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    expect(result.skipped.some((item) => /候选超出上限/.test(item.reason))).toBe(true)
  })

  test('Given 命令 commit 又删掉跟踪文件 When 回退 Then 按 preHead 重建该文件', async () => {
    const sessionId = 'headmoved-delete'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n', 'gone.txt': '重要内容\n' })

    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: repo })
    rmSync(join(repo, 'gone.txt'), { force: true })
    git(['add', '--', '.'], repo)
    git(['commit', '-m', '命令自己提交并删文件'], repo)
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: repo, aborted: false })

    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    expect(existsSync(join(repo, 'gone.txt'))).toBe(true)
    // 还原走的是 buildHeadRestoreContent，行尾按当前工作区习惯归一化，这里只比内容本体。
    expect(readFileSync(join(repo, 'gone.txt'), 'utf-8').replace(/\r\n/g, '\n')).toBe('重要内容\n')
  })
})

suite('真实 status 模式端到端（几百条脏项，workspace-files 形态）', () => {
  test('Given 300 个跟踪文件全部处于脏状态 When 命令改一个干净文件并新建一个 Then 只还原那一个并删掉新建', async () => {
    const sessionId = 'status-bulk-dirty'
    const files: Record<string, string> = { 'clean.txt': '命令前就有的内容\n' }
    for (let index = 0; index < 300; index += 1) files[`src/f${index}.ts`] = `export const v = ${index}\n`
    const repo = makeRepo(sessionId, files)

    // workspace-files 形态：大量文件在命令执行之前就已经是脏的。
    for (let index = 0; index < 300; index += 1) writeFileSync(join(repo, 'src', `f${index}.ts`), `export const v = ${index} // dirty\n`)
    expect(git(['status', '--porcelain'], repo).trim().split('\n').length).toBe(300)

    await recordShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: repo })
    writeFileSync(join(repo, 'clean.txt'), '命令改过\n', 'utf-8')
    writeFileSync(join(repo, 'created-by-cmd.txt'), '命令新建\n', 'utf-8')
    await commitShellPreImage({ sessionId, toolCallId: `${sessionId}-c1`, cwd: repo, aborted: false })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    expect(readFileSync(join(repo, 'clean.txt'), 'utf-8')).toBe('命令前就有的内容\n')
    expect(existsSync(join(repo, 'created-by-cmd.txt'))).toBe(false)
    // 命令前已脏的 300 个文件不该被这次回退碰一下（命令本身也没改它们）。
    for (let index = 0; index < 300; index += 1) {
      expect(readFileSync(join(repo, 'src', `f${index}.ts`), 'utf-8')).toBe(`export const v = ${index} // dirty\n`)
    }
    expect(result.filesChanged.some((item) => item.startsWith('clean.txt'))).toBe(true)
    // 几百条脏项没有把状态模式挤爆：状态差异、前镜像 blob、新建文件判定都照常工作。
    expect(result.skipped.every((item) => !/超出上限|整仓过大/.test(item.reason))).toBe(true)
  }, 180_000)
})
