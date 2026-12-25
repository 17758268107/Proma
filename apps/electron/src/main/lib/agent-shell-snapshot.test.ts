import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import { resolveAgentFileSnapshotsDir } from './config-paths'
import { recordFileMutationPreImage, commitFileMutation, stampFileSnapshotUuids, restoreFilesAfterMutation } from './agent-file-snapshot'
import { commitShellPreImage, recordShellPreImage, clearTrackedCountCacheForTest, setShellSnapshotLimitsForTest } from './agent-shell-snapshot'
import { updateSettings } from './settings-service'

const DEFAULT_LIMITS = {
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
}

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
  // 没有 git 时整套用例都是空跑，只打印提示，不让 CI 因此失败。
  console.warn('[agent-shell-snapshot.test] 未检测到 git 可执行文件，命令快照用例全部跳过（空跑）')
}

beforeAll(() => {
  tempRoot = mkdtempSync(join(os.tmpdir(), 'proma-shell-snapshot-'))
  process.env.PROMA_CONFIG_DIR = join(tempRoot, 'config')
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
})

afterEach(() => {
  setShellSnapshotLimitsForTest(DEFAULT_LIMITS)
  // 预算改过就必须清计数缓存，否则上一条用例的「超预算」结论会串到下一条。
  clearTrackedCountCacheForTest()
  // 命令快照的两个可选项也回到默认，避免脏文件开关串用例。
  updateSettings({ agentShellSnapshotRoots: [], agentRewindRestoreDirty: false })
})

function git(args: string[], cwd: string): string {
  return execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** 建一个已有一次提交的临时 git 仓库，文件名与内容一并写入。 */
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

/** 复刻一条命令工具的执行：命令前快照 → 命令改文件 → 命令后采集。 */
async function runShellCall(
  sessionId: string,
  repo: string,
  toolCallId: string,
  mutate: () => void,
): Promise<void> {
  await recordShellPreImage({ sessionId, toolCallId, cwd: repo })
  mutate()
  await commitShellPreImage({ sessionId, toolCallId, cwd: repo, aborted: false })
}

const suite = gitAvailable ? describe : describe.skip

suite('Bash/PowerShell 命令快照与回退还原', () => {
  test('Given 干净跟踪文件被命令改掉 When 回退 Then 用 git HEAD 覆回并标注来源', async () => {
    const sessionId = 'shell-head-restore'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令改过的内容', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(read(repo, 'a.txt')).toBe('v1\n')
    expect(result.filesChanged).toEqual(['a.txt（由 git HEAD 还原）'])
    expect(result.skipped).toEqual([])
  })

  test('Given 命令新建未跟踪文件 When 回退 Then 该文件被删除', async () => {
    const sessionId = 'shell-new-file'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'gen.txt'), '命令产物', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(existsSync(join(repo, 'gen.txt'))).toBe(false)
    expect(result.filesChanged).toEqual(['gen.txt'])
    expect(result.skipped).toEqual([])
  })

  test('Given 命令前文件已是改动状态 When 回退 Then 默认不覆回并另存可取回的前镜像', async () => {
    const sessionId = 'shell-dirty-deferred'
    const repo = makeRepo(sessionId, { 'd.txt': 'HEAD 版本\n' })
    writeFileSync(join(repo, 'd.txt'), '命令执行前用户改的内容\n', 'utf-8')

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'd.txt'), '命令又改成这个', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 默认保守：不覆回命令前的内容，避免连带丢弃用户手工改动的判断。
    expect(read(repo, 'd.txt')).toBe('命令又改成这个')
    expect(result.filesChanged).toEqual([])
    expect(result.skipped).toHaveLength(1)
    const reason = result.skipped[0]?.reason ?? ''
    expect(reason).toContain('命令前该文件已是改动状态，覆回会连带丢弃你的手工改动，已另存前镜像：')
    const pendingPath = reason.split('已另存前镜像：')[1] ?? ''
    expect(existsSync(pendingPath)).toBe(true)
    expect(readFileSync(pendingPath, 'utf-8')).toBe('命令执行前用户改的内容\n')
  })

  test('Given 打开脏文件覆回开关 When 回退 Then 覆回命令前内容并标注含手工改动', async () => {
    updateSettings({ agentRewindRestoreDirty: true })
    const sessionId = 'shell-dirty-restored'
    const repo = makeRepo(sessionId, { 'd.txt': 'HEAD 版本\n' })
    writeFileSync(join(repo, 'd.txt'), '命令执行前用户改的内容\n', 'utf-8')

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'd.txt'), '命令又改成这个', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(read(repo, 'd.txt')).toBe('命令执行前用户改的内容\n')
    expect(result.filesChanged).toEqual(['d.txt（含回退前的手工改动）'])
    expect(result.skipped).toEqual([])
  })

  test('Given 命令删掉了干净跟踪文件 When 回退 Then 按 preHead 重建并标注', async () => {
    const sessionId = 'shell-deleted-rebuild'
    const repo = makeRepo(sessionId, { 'gone.txt': '原内容\n' })

    await runShellCall(sessionId, repo, 'call-1', () => rmSync(join(repo, 'gone.txt')))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(read(repo, 'gone.txt').replace(/\r\n/g, '\n')).toBe('原内容\n')
    // 文件已被删掉，主行尾只能按 .gitattributes / core.autocrlf 兜底推断，标注按实际策略拼。
    expect(result.filesChanged).toHaveLength(1)
    expect(result.filesChanged[0]).toContain('gone.txt')
    expect(result.filesChanged[0]).toContain('（命令删除的文件已重建）')
    expect(result.skipped).toEqual([])
  })

  test('Given 命令删掉了命令前已脏的文件 When 回退并打开覆回开关 Then 用前镜像 blob 重建', async () => {
    updateSettings({ agentRewindRestoreDirty: true })
    const sessionId = 'shell-deleted-dirty-rebuild'
    const repo = makeRepo(sessionId, { 'gone.txt': 'HEAD 版本\n' })
    writeFileSync(join(repo, 'gone.txt'), '命令执行前用户改的内容\n', 'utf-8')

    await runShellCall(sessionId, repo, 'call-1', () => rmSync(join(repo, 'gone.txt')))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(read(repo, 'gone.txt')).toBe('命令执行前用户改的内容\n')
    expect(result.filesChanged).toEqual(['gone.txt（含回退前的手工改动）（命令删除的文件已重建）'])
  })

  test('Given 命令快照只允许某个前缀 When 命令 cwd 不在前缀下 Then 完全不做快照', async () => {
    const sessionId = 'shell-roots-out-of-scope'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })
    const allowed = join(tempRoot, `${sessionId}-allowed`)
    mkdirSync(allowed, { recursive: true })
    updateSettings({ agentShellSnapshotRoots: [allowed] })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令改过的内容', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 不在允许前缀下：连「未快照」都不记，命令产物原样留着。
    expect(read(repo, 'a.txt')).toBe('命令改过的内容')
    expect(result.filesChanged).toEqual([])
    expect(result.skipped).toEqual([])
  })

  test('Given 命令快照允许前缀覆盖命令 cwd When 回退 Then 照常按前缀内快照还原', async () => {
    const sessionId = 'shell-roots-in-scope'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })
    updateSettings({ agentShellSnapshotRoots: [tempRoot] })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令改过的内容', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(read(repo, 'a.txt')).toBe('v1\n')
    expect(result.filesChanged).toEqual(['a.txt（由 git HEAD 还原）'])
  })

  test('Given 命令前文件已是改动状态且 pending 副本超总量上限 When 连续回退 Then 最旧副本被丢并说明', async () => {
    const sessionId = 'shell-pending-pruned'
    const repo = makeRepo(sessionId, { 'd1.txt': 'H1\n', 'd2.txt': 'H2\n' })
    writeFileSync(join(repo, 'd1.txt'), '手工改的 d1\n', 'utf-8')
    writeFileSync(join(repo, 'd2.txt'), '手工改的 d2\n', 'utf-8')
    // 只留一份副本的容量：第二条脏文件另存时把第一条的副本挤掉。
    setShellSnapshotLimitsForTest({ maxPendingBytes: '手工改的 d2\n'.length + 1 })

    await runShellCall(sessionId, repo, 'call-1', () => {
      writeFileSync(join(repo, 'd1.txt'), '命令改过 d1\n', 'utf-8')
      writeFileSync(join(repo, 'd2.txt'), '命令改过 d2\n', 'utf-8')
    })
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(read(repo, 'd1.txt')).toBe('命令改过 d1\n')
    expect(read(repo, 'd2.txt')).toBe('命令改过 d2\n')
    const pruned = result.skipped.filter((item) => item.reason.includes('前镜像副本超过快照总量上限，已丢弃最旧副本'))
    expect(pruned).toHaveLength(1)
    expect(pruned[0]?.filePath).toContain('pending')
    expect(pruned[0]?.reason).toContain('d1.txt')
  })

  test('Given 命令前已脏但内容未快照 When 回退 Then 记 skipped 并说明内容未快照', async () => {
    const sessionId = 'shell-dirty-truncated'
    const repo = makeRepo(sessionId, { 'd.txt': 'HEAD 版本\n' })
    writeFileSync(join(repo, 'd.txt'), '命令执行前用户改的内容\n', 'utf-8')
    // 预算压到 0：任何已脏文件都不存内容，等价于 blobsTruncated。
    setShellSnapshotLimitsForTest({ maxPreBlobFiles: 0 })

    await runShellCall(sessionId, repo, 'call-1', () => rmSync(join(repo, 'd.txt')))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.reason).toContain('命令执行前该文件已是改动状态，内容未快照')
    expect(result.filesChanged).toEqual([])
  })

  test('Given 命令目录不是 git 仓库 When 回退 Then 预算内子树按前镜像还原', async () => {
    const sessionId = 'shell-not-a-repo'
    const plain = join(tempRoot, `${sessionId}-plain`)
    mkdirSync(join(plain, 'sub'), { recursive: true })
    writeFileSync(join(plain, 'a.txt'), 'v1\n', 'utf-8')
    writeFileSync(join(plain, 'sub', 'b.txt'), '子目录原内容\n', 'utf-8')
    writeFileSync(join(plain, 'gone.txt'), '将被命令删掉\n', 'utf-8')

    await runShellCall(sessionId, plain, 'call-1', () => {
      writeFileSync(join(plain, 'a.txt'), '命令改过的内容', 'utf-8')
      writeFileSync(join(plain, 'sub', 'b.txt'), '命令改过子目录\n', 'utf-8')
      rmSync(join(plain, 'gone.txt'))
      writeFileSync(join(plain, 'new.txt'), '命令新建\n', 'utf-8')
    })
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: plain })

    expect(read(plain, 'a.txt')).toBe('v1\n')
    expect(read(plain, join('sub', 'b.txt'))).toBe('子目录原内容\n')
    expect(read(plain, 'gone.txt')).toBe('将被命令删掉\n')
    expect(existsSync(join(plain, 'new.txt'))).toBe(false)
    expect([...result.filesChanged].sort()).toEqual(['a.txt', 'gone.txt', 'new.txt', 'sub/b.txt'])
    expect(result.skipped).toEqual([])
  })

  test('Given 非 git 目录子树超出文件预算 When 回退 Then 预算内部分照常还原并报部分快照', async () => {
    const sessionId = 'shell-dir-over-budget'
    const plain = join(tempRoot, `${sessionId}-plain`)
    mkdirSync(plain, { recursive: true })
    writeFileSync(join(plain, 'a.txt'), 'a1\n', 'utf-8')
    writeFileSync(join(plain, 'b.txt'), 'b1\n', 'utf-8')
    // 预算只够扫一个文件：扫到的 a.txt 照常记前镜像，扫不到的 b.txt 不能再整条判「未快照」。
    setShellSnapshotLimitsForTest({ maxDirFiles: 1 })

    await runShellCall(sessionId, plain, 'call-1', () => {
      writeFileSync(join(plain, 'a.txt'), '命令改过 a\n', 'utf-8')
      writeFileSync(join(plain, 'b.txt'), '命令改过 b\n', 'utf-8')
    })
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: plain })

    expect(read(plain, 'a.txt')).toBe('a1\n')
    expect(read(plain, 'b.txt')).toBe('命令改过 b\n')
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.reason).toContain('仅快照预算内已扫描部分')
    expect(result.skipped[0]?.reason).toContain('停在files闸')
  })

  test('Given 命令在仓库子目录 When 回退 Then 只还原子树内的改动', async () => {
    const sessionId = 'shell-subtree-scope'
    const repo = makeRepo(sessionId, { 'sub/a.txt': 'a1\n', 'other/b.txt': 'b1\n' })
    const sub = join(repo, 'sub')

    await recordShellPreImage({ sessionId, toolCallId: 'call-1', cwd: sub })
    writeFileSync(join(sub, 'a.txt'), '命令改过子树\n', 'utf-8')
    writeFileSync(join(repo, 'other', 'b.txt'), '命令改过子树外\n', 'utf-8')
    await commitShellPreImage({ sessionId, toolCallId: 'call-1', cwd: sub, aborted: false })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: sub })

    expect(read(sub, 'a.txt')).toBe('a1\n')
    // 子树外的改动压根没进快照范围，也不该被还原。
    expect(read(repo, join('other', 'b.txt'))).toBe('命令改过子树外\n')
    expect(result.filesChanged).toEqual(['a.txt（由 git HEAD 还原）'])
    expect(result.skipped).toEqual([])
  })

  test('Given 命令只改了行尾 When 回退 Then 不覆写并说明只差行尾', async () => {
    const sessionId = 'shell-eol-only'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\nv2\n' })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), 'v1\r\nv2\r\n', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(readFileSync(join(repo, 'a.txt'), 'utf-8')).toBe('v1\r\nv2\r\n')
    expect(result.filesChanged).toEqual([])
    expect(result.skipped[0]?.reason).toContain('内容与 HEAD 归一化后一致（仅行尾差异），未覆写')
  })

  test('Given 命令把 LF 文件改成 CRLF 主行尾后真改了内容 When 回退 Then 按当前行尾覆回并标注', async () => {
    const sessionId = 'shell-eol-converted'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\nv2\n' })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令内容\r\nv2\r\n', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(readFileSync(join(repo, 'a.txt'), 'utf-8')).toBe('v1\r\nv2\r\n')
    expect(result.filesChanged).toEqual(['a.txt（由 git HEAD 还原）（按当前行尾还原）'])
  })

  test('Given 命令自己提交了改动 When 回退 Then 按命令前 HEAD 的跟踪清单还原并如实上报 HEAD 变动', async () => {
    const sessionId = 'shell-head-moved'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })

    await recordShellPreImage({ sessionId, toolCallId: 'call-1', cwd: repo })
    writeFileSync(join(repo, 'a.txt'), '命令改过并自行提交\n', 'utf-8')
    git(['add', '--', 'a.txt'], repo)
    git(['commit', '-m', '命令自行提交'], repo)
    await commitShellPreImage({ sessionId, toolCallId: 'call-1', cwd: repo, aborted: false })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 自行提交后工作区是干净的，status 差异看不出改动集；L7 改用命令前 HEAD 的跟踪清单补候选，
    // 于是这个文件真能回到提交前的内容，同时 HEAD 被挪走这件事照样如实上报。
    expect(read(repo, 'a.txt')).toBe('v1\n')
    expect(result.filesChanged.some((item) => item.startsWith('a.txt'))).toBe(true)
    expect(result.skipped[0]?.reason).toContain('这条命令改动了 HEAD')
  })

  test('Given 跟踪文件数超过预算 When 回退 Then 降级 mtime 窗口模式只还原真被改的文件', async () => {
    const sessionId = 'shell-tracked-over-budget'
    const repo = makeRepo(sessionId, { 'a.txt': '1\n', 'b.txt': '2\n', 'c.txt': '3\n' })
    setShellSnapshotLimitsForTest({ maxTrackedFiles: 2 })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令改过的内容', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 不再全有或全无：mtime 候选里内容与 preHead 相等的（b.txt/c.txt）被去噪跳过。
    expect(read(repo, 'a.txt')).toBe('1\n')
    expect(read(repo, 'b.txt')).toBe('2\n')
    expect(result.filesChanged).toEqual(['a.txt（由 git HEAD 还原）'])
    expect(result.skipped).toEqual([])
  })

  test('Given mtime 模式扫到 preHead 里没有的文件 When 回退 Then 不删它并报无前镜像', async () => {
    const sessionId = 'shell-mtime-new-file'
    const repo = makeRepo(sessionId, { 'a.txt': '1\n' })
    setShellSnapshotLimitsForTest({ maxTrackedFiles: 0 })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'gen.txt'), '命令产物', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // mtime 降级模式不做命令前扫描：preHead 查不到就分不清「命令新建」还是「本来就未跟踪」，
    // 因此绝不参与删除分支（不能因为现在存在就删掉用户文件），只逐文件如实报无前镜像。
    expect(existsSync(join(repo, 'gen.txt'))).toBe(true)
    expect(result.filesChanged).toEqual([])
    expect(result.skipped.some((item) => item.filePath === 'gen.txt' && item.reason.includes('mtime 降级模式未做命令前扫描'))).toBe(true)
  })

  test('Given mtime 模式的跟踪文件 When 回退 Then 用 preHead 内容当前镜像并可参与合并链', async () => {
    const sessionId = 'shell-mtime-head-preimage'
    const repo = makeRepo(sessionId, { 'a.txt': '命令前内容\n' })
    setShellSnapshotLimitsForTest({ maxTrackedFiles: 0 })
    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令改过\n', 'utf-8'))
    // 之后 Write 又改一次：命令前镜像（preHead 的「命令前内容」）必须能进同一条链，把文件一路带回最早那份。
    await recordFileMutationPreImage({ sessionId, toolCallId: 'call-edit', toolName: 'edit', filePath: join(repo, 'a.txt'), cwd: repo })
    writeFileSync(join(repo, 'a.txt'), 'Write 改过\n', 'utf-8')
    await commitFileMutation({ sessionId, toolCallId: 'call-edit', isError: false })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    expect(read(repo, 'a.txt')).toBe('命令前内容\n')
    expect(result.filesChanged.length).toBe(1)
  })

  test('Given mtime 模式只是刷新了 mtime When 回退 Then 内容相等不还原也不报未还原', async () => {
    const sessionId = 'shell-mtime-denoise'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })
    setShellSnapshotLimitsForTest({ maxTrackedFiles: 0 })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), 'v1\n', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(result.filesChanged).toEqual([])
    expect(result.skipped).toEqual([])
  })

  test('Given mtime 扫描命中数超预算 When 回退 Then 预算内改动照常还原并如实报只覆盖部分', async () => {
    const sessionId = 'shell-mtime-over-budget'
    const repo = makeRepo(sessionId, { 'a.txt': '1\n', 'b.txt': '2\n' })
    setShellSnapshotLimitsForTest({ maxTrackedFiles: 0, mtimeMaxHits: 1 })

    await runShellCall(sessionId, repo, 'call-1', () => {
      writeFileSync(join(repo, 'a.txt'), '命令改过 a\n', 'utf-8')
      writeFileSync(join(repo, 'b.txt'), '命令改过 b\n', 'utf-8')
    })
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 命中数闸只放行一个候选：另一个文件保持命令后的内容，但预算内的改动不许被整体放弃。
    expect(result.filesChanged).toHaveLength(1)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.reason).toContain('命令目录过大，仅覆盖预算内发现的改动，已扫描')
  })

  test('Given status 改动条目超过预算 When 回退 Then 同样降级 mtime 窗口模式', async () => {
    const sessionId = 'shell-status-over-budget'
    const repo = makeRepo(sessionId, { 'a.txt': '1\n', 'b.txt': '2\n', 'c.txt': '3\n' })
    writeFileSync(join(repo, 'a.txt'), '脏\n', 'utf-8')
    writeFileSync(join(repo, 'b.txt'), '脏\n', 'utf-8')
    setShellSnapshotLimitsForTest({ maxStatusEntries: 1 })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令改过的内容', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 已知限制：mtime 模式没有命令前状态，命令前就已脏的文件只能按 preHead 覆回。
    expect(read(repo, 'a.txt')).toBe('1\n')
    expect(result.filesChanged.length).toBeGreaterThan(0)
    expect(result.skipped).toEqual([])
  })

  test('Given git 命令超时 When 回退 Then 未快照并说明超时', async () => {
    const sessionId = 'shell-git-timeout'
    const repo = makeRepo(sessionId, { 'a.txt': '1\n' })
    setShellSnapshotLimitsForTest({ gitTimeoutMs: 1, statusTimeoutMs: 1 })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令改过的内容', 'utf-8'))
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(read(repo, 'a.txt')).toBe('命令改过的内容')
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.reason).toContain('git 命令超时')
  })

  test('Given 同一文件既有命令快照又有 Write 快照 When 回退 Then 跨阶段合并还原到最早那份前镜像', async () => {
    const sessionId = 'shell-covered-by-write'
    const repo = makeRepo(sessionId, { 'both.txt': 'v0\n' })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'both.txt'), 'v1\n', 'utf-8'))
    const target = join(repo, 'both.txt')
    await recordFileMutationPreImage({ sessionId, toolCallId: 'call-write', toolName: 'write', filePath: target, cwd: repo })
    writeFileSync(target, 'v2\n', 'utf-8')
    await commitFileMutation({ sessionId, toolCallId: 'call-write', isError: false })
    stampFileSnapshotUuids({ sessionId, uuidByToolCallId: new Map([['call-write', 'assistant-1']]) })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // Write 快照回到 v1、命令快照回到 v0：两套记录合并成一条链，落点是窗口里时间最早的 v0。
    expect(read(repo, 'both.txt')).toBe('v0\n')
    expect(result.filesChanged).toEqual(['both.txt（由 git HEAD 还原）'])
    expect(result.skipped).toEqual([])
  })

  test('Given 命令之后文件又被手工改 When 回退 Then 漂移跳过不覆盖', async () => {
    const sessionId = 'shell-drifted'
    const repo = makeRepo(sessionId, { 'a.txt': 'v1\n' })

    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'a.txt'), '命令改过的内容', 'utf-8'))
    writeFileSync(join(repo, 'a.txt'), '用户手工改的内容', 'utf-8')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    expect(read(repo, 'a.txt')).toBe('用户手工改的内容')
    expect(result.filesChanged).toEqual([])
    expect(result.skipped[0]?.reason).toContain('该次命令之后文件又被修改过')
  })

  test('Given 命令记录数超过上限 When 再记一条命令 Then 最旧记录被丢弃并清掉孤儿 blob', async () => {
    const sessionId = 'shell-record-cap'
    const repo = makeRepo(sessionId, { 'd.txt': 'HEAD 版本\n' })
    setShellSnapshotLimitsForTest({ maxRecords: 1 })

    writeFileSync(join(repo, 'd.txt'), '脏内容A\n', 'utf-8')
    await runShellCall(sessionId, repo, 'call-1', () => writeFileSync(join(repo, 'd.txt'), '命令1 改成这个\n', 'utf-8'))
    expect(readManifest(sessionId).map((record) => record.toolCallId)).toEqual(['call-1'])
    expect(listBlobs(sessionId)).toHaveLength(1)

    writeFileSync(join(repo, 'd.txt'), '脏内容B\n', 'utf-8')
    await runShellCall(sessionId, repo, 'call-2', () => writeFileSync(join(repo, 'd.txt'), '命令2 改成这个\n', 'utf-8'))

    expect(readManifest(sessionId).map((record) => record.toolCallId)).toEqual(['call-2'])
    // 只保留最新记录引用的 blob，call-1 的脏内容 blob 应被清走。
    expect(listBlobs(sessionId)).toHaveLength(1)
  })
})

interface ManifestRecord {
  seq: number
  toolCallId: string
  toolName: string
  committed: boolean
}

function readManifest(sessionId: string): ManifestRecord[] {
  const file = join(resolveAgentFileSnapshotsDir(sessionId), 'manifest.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ManifestRecord)
}

function listBlobs(sessionId: string): string[] {
  const dir = join(resolveAgentFileSnapshotsDir(sessionId), 'blobs')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.endsWith('.bin'))
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), 'utf-8')
}
