import { afterEach, beforeAll, afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import { clearTrackedCountCacheForTest, commitShellPreImage, recordShellPreImage, clearShellSnapshotBudgetPinsForTest } from './agent-shell-snapshot'
import { restoreFilesAfterMutation } from './agent-file-snapshot'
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
  console.warn('[agent-shell-snapshot-strict.test] 未检测到 git 可执行文件，严格快照用例全部跳过（空跑）')
}

beforeAll(() => {
  tempRoot = mkdtempSync(join(os.tmpdir(), 'proma-shell-strict-'))
  process.env.PROMA_CONFIG_DIR = join(tempRoot, 'config')
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
  rmSync(tempRoot, { recursive: true, force: true })
})

afterEach(() => {
  clearShellSnapshotBudgetPinsForTest()
  clearTrackedCountCacheForTest()
  updateSettings({
    agentShellSnapshotRoots: [],
    agentRewindRestoreDirty: false,
    agentShellStrictSnapshot: false,
    agentShellSnapshotBudget: undefined,
  })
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
  git(['add', '.'], repo)
  git(['commit', '-m', 'init'], repo)
  return repo
}

async function runShellCall(sessionId: string, repo: string, toolCallId: string, mutate: () => void): Promise<void> {
  await recordShellPreImage({ sessionId, toolCallId, cwd: repo })
  mutate()
  await commitShellPreImage({ sessionId, toolCallId, cwd: repo, aborted: false })
}

const suite = gitAvailable ? describe : describe.skip

suite('命令快照严格模式（settings.agentShellStrictSnapshot）', () => {
  test('Given 严格模式且 mtime 降级 When 命令改了一个命令前就存在的未跟踪文件 Then 按命令前内容覆回', async () => {
    const sessionId = 'shell-strict-untracked-restore'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n', 'b.txt': 'v2\n' })
    writeFileSync(join(repo, 'note.txt'), '命令前手写的笔记\n', 'utf-8')
    updateSettings({ agentShellStrictSnapshot: true, agentShellSnapshotBudget: { maxTrackedFiles: 1 } })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'note.txt'), '命令改写过的笔记\n', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(readFileSync(join(repo, 'note.txt'), 'utf-8')).toBe('命令前手写的笔记\n')
    expect(result.filesChanged).toContain('note.txt')
  })

  test('Given 严格模式且 mtime 降级 When 命令新建未跟踪文件 Then 判定为新建并删除', async () => {
    const sessionId = 'shell-strict-untracked-new'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n', 'b.txt': 'v2\n' })
    updateSettings({ agentShellStrictSnapshot: true, agentShellSnapshotBudget: { maxTrackedFiles: 1 } })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'gen.txt'), '命令产物\n', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(existsSync(join(repo, 'gen.txt'))).toBe(false)
    expect(result.filesChanged).toContain('gen.txt')
  })

  test('Given 严格模式但命令前扫描超预算 When 回退 Then 退回 mtime 降级并写明已扫 N 项', async () => {
    const sessionId = 'shell-strict-over-budget'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n', 'b.txt': 'v2\n', 'c.txt': 'v3\n' })
    writeFileSync(join(repo, 'note.txt'), '命令前手写的笔记\n', 'utf-8')
    updateSettings({ agentShellStrictSnapshot: true, agentShellSnapshotBudget: { maxTrackedFiles: 1, maxDirFiles: 1 } })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'note.txt'), '命令改写过的笔记\n', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 超预算就不保留半成品前镜像：文件保持命令后的样子，绝不误覆回、也不误删。
    expect(readFileSync(join(repo, 'note.txt'), 'utf-8')).toBe('命令改写过的笔记\n')
    const notes = result.skipped.map((item) => item.reason).join('\n')
    expect(notes).toContain('严格模式扫描未跟踪文件超预算（已扫 1 项）')
    expect(notes).toContain('mtime 降级模式未做命令前扫描')
  })

  test('Given 默认（非严格）模式 When mtime 降级遇到未跟踪文件 Then 仍照旧只报原因不覆回不删除', async () => {
    const sessionId = 'shell-strict-default-path'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n', 'b.txt': 'v2\n' })
    writeFileSync(join(repo, 'note.txt'), '命令前手写的笔记\n', 'utf-8')
    updateSettings({ agentShellSnapshotBudget: { maxTrackedFiles: 1 } })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'note.txt'), '命令改写过的笔记\n', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(readFileSync(join(repo, 'note.txt'), 'utf-8')).toBe('命令改写过的笔记\n')
    expect(result.skipped.some((item) => item.filePath === 'note.txt' && item.reason.includes('mtime 降级模式未做命令前扫描'))).toBe(true)
  })
})
