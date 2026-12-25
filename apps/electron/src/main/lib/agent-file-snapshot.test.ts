import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@proma/shared'
import { getAgentSessionsIndexPath, resolveAgentFileSnapshotsDir } from './config-paths'
import {
  clearRestoreJournal,
  commitFileMutation,
  readBlob,
  recordFileMutationPreImage,
  replayRestoreJournal,
  restoreFilesAfterMutation,
  stampFileSnapshotUuids,
} from './agent-file-snapshot'
import {
  clearTrackedCountCacheForTest,
  commitShellPreImage,
  recordShellPreImage,
  setShellSnapshotLimitsForTest,
} from './agent-shell-snapshot'

const originalConfigDir = process.env.PROMA_CONFIG_DIR

/** 模拟会话 cwd，快照只覆盖其下的文件。 */
let cwd: string

beforeAll(() => {
  const tempDir = mkdtempSync(join(os.tmpdir(), 'proma-file-snapshot-'))
  cwd = join(tempDir, 'workspace')
  mkdirSync(cwd, { recursive: true })
  process.env.PROMA_CONFIG_DIR = join(tempDir, 'config')
})

afterAll(() => {
  if (originalConfigDir === undefined) {
    delete process.env.PROMA_CONFIG_DIR
  } else {
    process.env.PROMA_CONFIG_DIR = originalConfigDir
  }
})

interface ManifestRecord {
  seq: number
  toolCallId: string
  filePath: string
  /** 已被某次回退消费（打标记、不再物理删除）。 */
  consumedByRewind?: string
  assistantUuid?: string
  existed: boolean
  committed: boolean
  preBlob?: string
  postBlob?: string
}

function readManifest(sessionId: string): ManifestRecord[] {
  const file = join(resolveAgentFileSnapshotsDir(sessionId), 'manifest.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ManifestRecord)
}

/** 复刻工具的一次成功写入：记前镜像 → 落盘 → 提交后镜像 → stamp 轮次 uuid。 */
async function applyWrite(input: {
  sessionId: string
  toolCallId: string
  filePath: string
  content: string
  assistantUuid?: string
}): Promise<void> {
  await recordFileMutationPreImage({
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    toolName: 'write',
    filePath: input.filePath,
    cwd,
  })
  writeFileSync(input.filePath, input.content, 'utf-8')
  await commitFileMutation({ sessionId: input.sessionId, toolCallId: input.toolCallId, isError: false })
  if (input.assistantUuid) {
    stampFileSnapshotUuids({ sessionId: input.sessionId, uuidByToolCallId: new Map([[input.toolCallId, input.assistantUuid]]) })
  }
}

describe('Agent 文件写入快照', () => {
  test('Given Write 新建文件 When 回退到该轮之前 Then 文件被删除', async () => {
    const sessionId = 'snapshot-new-file'
    const target = join(cwd, 'new-file.txt')
    await applyWrite({ sessionId, toolCallId: 'call-new', filePath: target, content: '新内容', assistantUuid: 'assistant-1' })
    expect(readFileSync(target, 'utf-8')).toBe('新内容')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })

    expect(existsSync(target)).toBe(false)
    expect(result.filesChanged).toEqual(['new-file.txt'])
    expect(result.skipped).toEqual([])
  })

  test('Given Edit 修改既有文件 When 回退到该轮之前 Then 内容回到前镜像', async () => {
    const sessionId = 'snapshot-edit-file'
    const target = join(cwd, 'edited.txt')
    writeFileSync(target, '原始内容', 'utf-8')
    await applyWrite({ sessionId, toolCallId: 'call-edit', filePath: target, content: '改后内容', assistantUuid: 'assistant-1' })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })

    expect(readFileSync(target, 'utf-8')).toBe('原始内容')
    expect(result.filesChanged).toEqual(['edited.txt'])
  })

  test('Given 工具执行失败 When 提交 isError Then manifest 不留该条也不回退文件', async () => {
    const sessionId = 'snapshot-error-commit'
    const target = join(cwd, 'failed.txt')
    writeFileSync(target, '原始内容', 'utf-8')
    await recordFileMutationPreImage({ sessionId, toolCallId: 'call-fail', toolName: 'write', filePath: target, cwd })
    await commitFileMutation({ sessionId, toolCallId: 'call-fail', isError: true })

    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })
    expect(readFileSync(target, 'utf-8')).toBe('原始内容')
    expect(result.filesChanged).toEqual([])
  })

  test('Given 回退前文件又被外部改过 When 还原 Then 跳过不覆盖并记录原因', async () => {
    const sessionId = 'snapshot-drifted'
    const target = join(cwd, 'drifted.txt')
    await applyWrite({ sessionId, toolCallId: 'call-drift', filePath: target, content: 'Agent 写的内容', assistantUuid: 'assistant-1' })
    writeFileSync(target, '用户手工改的内容', 'utf-8')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })

    expect(readFileSync(target, 'utf-8')).toBe('用户手工改的内容')
    expect(result.filesChanged).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.filePath).toBe('drifted.txt')
    expect(result.skipped[0]?.reason).toContain('又被修改过')
  })

  test('Given 同一文件被两轮连续修改 When 回退到两轮之前 Then 按 seq 倒序还原到最初内容', async () => {
    const sessionId = 'snapshot-chained'
    const target = join(cwd, 'chained.txt')
    writeFileSync(target, 'v0', 'utf-8')
    await applyWrite({ sessionId, toolCallId: 'call-1', filePath: target, content: 'v1', assistantUuid: 'assistant-1' })
    await applyWrite({ sessionId, toolCallId: 'call-2', filePath: target, content: 'v2', assistantUuid: 'assistant-2' })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })

    expect(readFileSync(target, 'utf-8')).toBe('v0')
    expect(result.filesChanged).toEqual(['chained.txt'])
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  test('Given 保留轮次已有文件改动 When 回退到该轮 Then 保留轮次的改动不动', async () => {
    const sessionId = 'snapshot-retained'
    const target = join(cwd, 'retained.txt')
    writeFileSync(target, 'v0', 'utf-8')
    await applyWrite({ sessionId, toolCallId: 'call-keep', filePath: target, content: 'v1', assistantUuid: 'assistant-keep' })
    await applyWrite({ sessionId, toolCallId: 'call-drop', filePath: target, content: 'v2', assistantUuid: 'assistant-drop' })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(['assistant-keep']), cwd })

    expect(readFileSync(target, 'utf-8')).toBe('v1')
    expect(result.filesChanged).toEqual(['retained.txt'])
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind).map((record) => record.toolCallId)).toEqual(['call-keep'])
  })

  test('Given 相对路径越过 cwd 或落在依赖目录 When 记录前镜像 Then 不写 manifest', async () => {
    const sessionId = 'snapshot-skipped-paths'
    const outside = join('..', 'outside.txt')
    const inNodeModules = join(cwd, 'node_modules', 'dep', 'a.ts')
    const inGit = join(cwd, '.git', 'config')
    mkdirSync(join(cwd, 'node_modules', 'dep'), { recursive: true })
    mkdirSync(join(cwd, '.git'), { recursive: true })

    for (const [toolCallId, filePath] of [['call-outside', outside], ['call-nm', inNodeModules], ['call-git', inGit]] as const) {
      await recordFileMutationPreImage({ sessionId, toolCallId, toolName: 'write', filePath, cwd })
    }

    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  test('Given 工具参数给出 cwd 外的绝对路径 When 记录前镜像 Then 照样快照', async () => {
    const sessionId = 'snapshot-outside-absolute'
    const outside = join(cwd, '..', 'outside-absolute.txt')
    writeFileSync(outside, '原内容', 'utf-8')

    await recordFileMutationPreImage({ sessionId, toolCallId: 'call-outside-abs', toolName: 'write', filePath: outside, cwd })

    const records = readManifest(sessionId)
    expect(records).toHaveLength(1)
    expect(records[0]?.existed).toBe(true)
  })

  test('Given 轮次 uuid 落定 When stamp 同轮 toolCall Then 仅未 stamp 的条目被补上', async () => {
    const sessionId = 'snapshot-stamp'
    const target = join(cwd, 'stamp.txt')
    await recordFileMutationPreImage({ sessionId, toolCallId: 'call-a', toolName: 'write', filePath: target, cwd })
    writeFileSync(target, 'A', 'utf-8')
    await commitFileMutation({ sessionId, toolCallId: 'call-a', isError: false })
    stampFileSnapshotUuids({ sessionId, uuidByToolCallId: new Map([['call-a', 'assistant-a']]) })

    const second = join(cwd, 'stamp-b.txt')
    await recordFileMutationPreImage({ sessionId, toolCallId: 'call-b', toolName: 'write', filePath: second, cwd })
    writeFileSync(second, 'B', 'utf-8')
    await commitFileMutation({ sessionId, toolCallId: 'call-b', isError: false })
    stampFileSnapshotUuids({ sessionId, uuidByToolCallId: new Map([['call-a', 'assistant-wrong'], ['call-b', 'assistant-b']]) })

    const records = readManifest(sessionId)
    expect(records.map((record) => [record.toolCallId, record.assistantUuid])).toEqual([
      ['call-a', 'assistant-a'],
      ['call-b', 'assistant-b'],
    ])
  })

  test('Given 快照预算放宽到 64MiB When 前镜像是 9MiB 文件 Then 仍然记录前镜像', async () => {
    const sessionId = 'snapshot-64mib-budget'
    const target = join(cwd, 'big.txt')
    writeFileSync(target, 'x'.repeat(9 * 1024 * 1024), 'utf-8')

    await recordFileMutationPreImage({ sessionId, toolCallId: 'call-big', toolName: 'write', filePath: target, cwd })

    const records = readManifest(sessionId)
    expect(records).toHaveLength(1)
    expect(records[0]?.preBlob).toBeString()
  })
})

// ===== 历史 Edit 反向重放与恢复日志 =====

/** 构造一条 edit / write 工具调用与其 tool_result 配对（isError 控制成功与否）。 */
function toolCallMessages(
  toolCallId: string,
  toolName: 'edit' | 'write' | 'bash',
  input: Record<string, unknown>,
  isError = false,
): SDKMessage[] {
  return [
    {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: toolCallId, name: toolName, input }] },
    } as unknown as SDKMessage,
    {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: toolCallId, is_error: isError }] },
    } as unknown as SDKMessage,
  ]
}

/** 拼一段 jsdiff 风格的 unified patch（Pi edit 的 toolResult.details.patch 就是这个形状）。 */
function unifiedPatch(file: string, minus: string[], plus: string[], contextBefore: string[] = [], contextAfter: string[] = []): string {
  const oldLines = contextBefore.length + minus.length + contextAfter.length
  const newLines = contextBefore.length + plus.length + contextAfter.length
  return [
    '===================================================================',
    `--- ${file}`,
    `+++ ${file}`,
    `@@ -1,${oldLines} +1,${newLines} @@`,
    ...contextBefore.map((line) => ` ${line}`),
    ...minus.map((line) => `-${line}`),
    ...plus.map((line) => `+${line}`),
    ...contextAfter.map((line) => ` ${line}`),
    '',
  ].join('\n')
}

/** 写会话索引与被丢弃那轮的 Pi artifact（含 toolResult.details.patch），供 patch 兜底读取。 */
function writePiArtifactPatch(sessionId: string, toolCallId: string, patch: string): void {
  const artifact = join(cwd, `${sessionId}.pi.jsonl`)
  const lines = [
    // 干扰行：compaction 内嵌的 toolCall 文本不是真 toolResult，必须被过滤掉。
    JSON.stringify({ type: 'compaction', message: { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: 'edit', arguments: { patch } }] } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: 'edit' }] } }),
    JSON.stringify({ type: 'message', message: { role: 'toolResult', toolCallId, toolName: 'edit', isError: false, details: { patch } } }),
  ]
  writeFileSync(artifact, `${lines.join('\n')}\n`, 'utf-8')

  const indexPath = getAgentSessionsIndexPath()
  const existing = existsSync(indexPath)
    ? (JSON.parse(readFileSync(indexPath, 'utf-8')) as { sessions?: Array<{ id: string }> })
    : {}
  const sessions = [...(existing.sessions ?? []), { id: sessionId, piSessionFile: artifact }]
  writeFileSync(indexPath, JSON.stringify({ version: 2, sessions }), 'utf-8')
}

function readJournal(sessionId: string): Array<{ filePath: string; existed: boolean; blob?: string; afterBlob?: string; afterExisted?: boolean }> {
  const file = join(resolveAgentFileSnapshotsDir(sessionId), 'restore-journal.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { filePath: string; existed: boolean; blob?: string; afterBlob?: string; afterExisted?: boolean })
}

/** 读恢复日志里某个 blob 指向的文本内容，缺 blob 或 blob 文件已被清掉都返回 null。 */
function blobText(sessionId: string, hash: string | undefined): string | null {
  if (!hash) return null
  return readBlob(sessionId, hash)?.toString('utf-8') ?? null
}

function blobFileExists(sessionId: string, hash: string | undefined): boolean {
  if (!hash) return false
  return existsSync(join(resolveAgentFileSnapshotsDir(sessionId), 'blobs', `${hash}.bin`))
}

/** blob 名就是内容的 sha1，测试里用它直接判断某个内容的快照还在不在 blobs/ 里。 */
function sha1Hex(text: string): string {
  return createHash('sha1').update(text).digest('hex')
}

/** 复刻工具的一次成功写入，工具名可指定 write / edit；其余与 applyWrite 一致。 */
async function applyMutation(input: {
  sessionId: string
  toolCallId: string
  toolName: 'write' | 'edit'
  filePath: string
  content: string
  assistantUuid?: string
  cwd?: string
}): Promise<void> {
  const base = input.cwd ?? cwd
  await recordFileMutationPreImage({
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    filePath: input.filePath,
    cwd: base,
  })
  writeFileSync(input.filePath, input.content, 'utf-8')
  await commitFileMutation({ sessionId: input.sessionId, toolCallId: input.toolCallId, isError: false })
  if (input.assistantUuid) {
    stampFileSnapshotUuids({ sessionId: input.sessionId, uuidByToolCallId: new Map([[input.toolCallId, input.assistantUuid]]) })
  }
}

/** 复刻一条命令工具的执行（非 git 目录走 dir 模式子树快照）：命令前快照 → 命令改文件 → 命令后采集。 */
async function runShellCall(sessionId: string, root: string, toolCallId: string, mutate: () => void): Promise<void> {
  await recordShellPreImage({ sessionId, toolCallId, cwd: root })
  mutate()
  await commitShellPreImage({ sessionId, toolCallId, cwd: root, aborted: false })
}

/** dir 模式要先靠 git 判定「该目录不是仓库」，没有 git 时这类用例空跑（与命令快照套件同样处理）。 */
const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
const testWithGit = gitAvailable ? test : test.skip

describe('Agent 历史 Edit 反向重放', () => {
  test('Given 文件没有快照条目但有历史 Edit When 回退 Then 按 newText→oldText 还原并标注来源', async () => {
    const sessionId = 'replay-single-edit'
    const target = join(cwd, 'replay-single.txt')
    writeFileSync(target, 'α\nBETA\nγ', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'β', newText: 'BETA' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('α\nβ\nγ')
    expect(result.filesChanged).toEqual(['replay-single.txt（由历史 Edit 参数逆向还原）'])
    expect(result.skipped).toEqual([])
  })

  test('Given newText 命中多次 When 逆向重放 Then 整个文件放弃并记匹配不唯一', async () => {
    const sessionId = 'replay-ambiguous'
    const target = join(cwd, 'replay-ambiguous.txt')
    writeFileSync(target, 'x and x', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'y', newText: 'x' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('x and x')
    expect(result.skipped[0]?.reason).toContain('匹配不唯一')
  })

  test('Given 文件是 CRLF 而参数是 LF When 逆向重放 Then 转换行尾后仍可还原', async () => {
    const sessionId = 'replay-crlf'
    const target = join(cwd, 'replay-crlf.txt')
    writeFileSync(target, 'l1\r\nl2\r\nl3\r\n', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'l2', newText: 'l2\nl3' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('l1\r\nl2\r\n')
    expect(result.filesChanged).toHaveLength(1)
  })

  test('Given 同一文件被多次 Edit When 逆向重放 Then 严格逆序链式还原到最初内容', async () => {
    const sessionId = 'replay-chained'
    const target = join(cwd, 'replay-chained.txt')
    writeFileSync(target, 'v2', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: [
        ...toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'v0', newText: 'v1' }] }),
        ...toolCallMessages('call-2', 'edit', { path: target, edits: [{ oldText: 'v1', newText: 'v2' }] }),
      ],
    })

    expect(readFileSync(target, 'utf-8')).toBe('v0')
    expect(result.filesChanged).toHaveLength(1)
  })

  test('Given 其中一次 Edit 失败 When 逆向重放 Then 失败那次不参与且只带成功的还原', async () => {
    const sessionId = 'replay-skips-failed'
    const target = join(cwd, 'replay-failed.txt')
    writeFileSync(target, 'v1', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: [
        ...toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'v0', newText: 'v1' }] }),
        ...toolCallMessages('call-2', 'edit', { path: target, edits: [{ oldText: 'v1', newText: 'v2' }] }, true),
      ],
    })

    expect(readFileSync(target, 'utf-8')).toBe('v0')
    expect(result.filesChanged).toHaveLength(1)
  })

  test('Given 同一次调用只有一条 edit 命中 When 逆向重放 Then 整文件放弃不写盘', async () => {
    const sessionId = 'replay-partial-call'
    const target = join(cwd, 'replay-partial.txt')
    writeFileSync(target, 'A\nQ', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', {
        path: target,
        edits: [{ oldText: 'a', newText: 'A' }, { oldText: 'z', newText: 'Z' }],
      }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('A\nQ')
    expect(result.skipped[0]?.reason).toContain('之后又被改动')
  })

  test('Given 同一次调用两条 edit 都命中 When 逆向重放 Then 一次性写回全部还原', async () => {
    const sessionId = 'replay-multi-edit'
    const target = join(cwd, 'replay-multi.txt')
    writeFileSync(target, 'α\nBETA\nGAMMA', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', {
        path: target,
        edits: [{ oldText: 'β', newText: 'BETA' }, { oldText: 'γ', newText: 'GAMMA' }],
      }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('α\nβ\nγ')
    expect(result.filesChanged).toHaveLength(1)
    expect(result.skipped).toEqual([])
  })

  test('Given 模糊逆向让原文变得不唯一 When 自校验 Then 正向复现不出来就保持原字节', async () => {
    const sessionId = 'replay-verify-failed'
    const target = join(cwd, 'replay-verify.txt')
    // 磁盘上是 ASCII 引号（Pi 落盘时被归一化过），工具参数里是弯引号 → 逆向只能走 fuzzy 层级。
    writeFileSync(target, '"q"\ndup\n', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', {
        path: target,
        edits: [{ oldText: 'dup', newText: '\u201Cq\u201D' }],
      }),
    })

    // 逆向会把首行写成 dup，得到 dup\ndup\n；正向 fuzzy 因为命中两次无法定位 → 整个文件不动。
    expect(readFileSync(target, 'utf-8')).toBe('"q"\ndup\n')
    expect(result.filesChanged).toEqual([])
    expect(result.skipped[0]?.reason).toContain('fuzzy 逆向未能自校验通过，未改动')
  })

  test('Given 历史里有一次 Write When 逆向重放 Then 一律跳过并说明覆盖前内容未记录', async () => {
    const sessionId = 'replay-historical-write'
    const target = join(cwd, 'replay-write.txt')
    writeFileSync(target, '现在的内容', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: [
        ...toolCallMessages('call-w', 'write', { path: target, content: '现在的内容' }),
        ...toolCallMessages('call-e', 'edit', { path: target, edits: [{ oldText: '旧', newText: '现在的内容' }] }),
      ],
    })

    expect(readFileSync(target, 'utf-8')).toBe('现在的内容')
    expect(result.skipped[0]?.reason).toContain('历史 Write 覆盖前的内容未被记录，无法恢复')
  })

  test('Given 快照已有该文件的 committed 条目 When 回退 Then 走快照还原不做逆向重放', async () => {
    const sessionId = 'replay-covered-by-snapshot'
    const target = join(cwd, 'replay-covered.txt')
    writeFileSync(target, 'v0', 'utf-8')
    await applyWrite({ sessionId, toolCallId: 'call-snap', filePath: target, content: 'v1', assistantUuid: 'assistant-1' })

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-replay', 'edit', { path: target, edits: [{ oldText: 'vX', newText: 'v1' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('v0')
    expect(result.filesChanged).toEqual(['replay-covered.txt'])
  })

  test('Given 落盘字节被 Pi 模糊兜底改过 When 逆向重放 Then 用 artifact 的 patch 反解还原', async () => {
    const sessionId = 'replay-patch-fallback'
    const target = join(cwd, 'replay-patch.txt')
    // Pi 的 fuzzy 分支会把落盘内容归一成 ASCII 引号，与入参 newText 不一致，精确匹配必然 0 次。
    writeFileSync(target, 'l1\nl2 "new"\nl3\n', 'utf-8')
    writePiArtifactPatch(sessionId, 'call-1', unifiedPatch('replay-patch.txt', ['l2 "old"'], ['l2 "new"'], ['l1'], ['l3']))

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'l2 “old”', newText: 'l2 “new”' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('l1\nl2 "old"\nl3\n')
    expect(result.filesChanged).toEqual(['replay-patch.txt（由历史 Edit 参数逆向还原）'])
    expect(result.skipped).toEqual([])
  })

  test('Given patch 的 + 行块在文件里出现多次 When 逆向重放 Then 整个文件放弃', async () => {
    const sessionId = 'replay-patch-ambiguous'
    const target = join(cwd, 'replay-patch-ambiguous.txt')
    writeFileSync(target, 'l2 "new"\nl2 "new"\n', 'utf-8')
    writePiArtifactPatch(sessionId, 'call-1', unifiedPatch('replay-patch-ambiguous.txt', ['l2 "old"'], ['l2 "new"']))

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'l2 “old”', newText: 'l2 “new”' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('l2 "new"\nl2 "new"\n')
    expect(result.filesChanged).toEqual([])
    expect(result.skipped).toHaveLength(1)
  })

  test('Given 只有 fuzzy 能命中 When 逆向重放 Then 归一后定位并整行写回且不动未触碰的行', async () => {
    const sessionId = 'replay-fuzzy-fallback'
    const target = join(cwd, 'replay-fuzzy.txt')
    // 未被这条 Edit 碰过的行保留原始字节（含行尾空白），被改写的那一行引号已被归一成 ASCII。
    writeFileSync(target, 'keep  \nhello "x"\nend  \n', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'hello “X”', newText: 'hello “x”' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('keep  \nhello “X”\nend  \n')
    expect(result.filesChanged).toEqual(['replay-fuzzy.txt（由历史 Edit 参数逆向还原）'])
    expect(result.skipped).toEqual([])
  })

  test('Given fuzzy 归一化后也命中多次 When 逆向重放 Then 整个文件放弃', async () => {
    const sessionId = 'replay-fuzzy-ambiguous'
    const target = join(cwd, 'replay-fuzzy-ambiguous.txt')
    writeFileSync(target, 'hello "x"\nhello "x"\n', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd,
      droppedMessages: toolCallMessages('call-1', 'edit', { path: target, edits: [{ oldText: 'hello “X”', newText: 'hello “x”' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('hello "x"\nhello "x"\n')
    expect(result.filesChanged).toEqual([])
    expect(result.skipped[0]?.reason).toContain('匹配不唯一')
  })

  test('Given 一次回退改了文件 When 正向重放恢复日志 Then 文件写回回退前的内容', async () => {
    const sessionId = 'journal-replay'
    const target = join(cwd, 'journal.txt')
    writeFileSync(target, 'v0', 'utf-8')
    await applyWrite({ sessionId, toolCallId: 'call-journal', filePath: target, content: 'v1', assistantUuid: 'assistant-1' })

    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })
    expect(readFileSync(target, 'utf-8')).toBe('v0')
    expect(readJournal(sessionId)).toHaveLength(1)

    const replayed = await replayRestoreJournal({ sessionId, cwd })

    expect(readFileSync(target, 'utf-8')).toBe('v1')
    expect(replayed.filesChanged).toEqual(['journal.txt'])
    expect(readJournal(sessionId)).toEqual([])
  })

  test('Given 回退删除了新建文件 When 正向重放恢复日志 Then 文件被重建', async () => {
    const sessionId = 'journal-recreate'
    const target = join(cwd, 'journal-created.txt')
    await applyWrite({ sessionId, toolCallId: 'call-created', filePath: target, content: 'created', assistantUuid: 'assistant-1' })

    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })
    expect(existsSync(target)).toBe(false)

    await replayRestoreJournal({ sessionId, cwd })

    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target, 'utf-8')).toBe('created')
  })

  test('Given 回退后文件又被改动 When 正向重放恢复日志 Then 跳过不覆盖并清空日志', async () => {
    const sessionId = 'journal-drifted'
    const target = join(cwd, 'journal-drift.txt')
    writeFileSync(target, 'v0', 'utf-8')
    await applyWrite({ sessionId, toolCallId: 'call-drift-journal', filePath: target, content: 'v1', assistantUuid: 'assistant-1' })

    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })
    expect(readFileSync(target, 'utf-8')).toBe('v0')

    // 回退之后用户又手工改了文件：撤销不能把这次手工编辑冲掉。
    writeFileSync(target, '回退后用户又改的内容', 'utf-8')
    const replayed = await replayRestoreJournal({ sessionId, cwd })

    expect(readFileSync(target, 'utf-8')).toBe('回退后用户又改的内容')
    expect(replayed.filesChanged).toEqual([])
    expect(replayed.skipped[0]?.reason).toContain('回退之后文件又被改动')
    expect(readJournal(sessionId)).toEqual([])
  })

  test('Given 连续两次回退 When 写恢复日志 Then 只保留最近一次的单槽内容', async () => {
    const sessionId = 'journal-single-slot'
    const first = join(cwd, 'journal-first.txt')
    const second = join(cwd, 'journal-second.txt')
    writeFileSync(first, 'a0', 'utf-8')
    writeFileSync(second, 'b0', 'utf-8')
    await applyWrite({ sessionId, toolCallId: 'call-j1', filePath: first, content: 'a1', assistantUuid: 'assistant-1' })
    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })
    expect(readJournal(sessionId).map((entry) => entry.filePath)).toHaveLength(1)

    await applyWrite({ sessionId, toolCallId: 'call-j2', filePath: second, content: 'b1', assistantUuid: 'assistant-2' })
    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })

    const entries = readJournal(sessionId)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.filePath.endsWith('journal-second.txt')).toBe(true)
    // 撤销槽覆盖后，上一个文件的内容不再受日志保护。
    clearRestoreJournal(sessionId)
    expect(readJournal(sessionId)).toEqual([])
    expect(statSync(first).size).toBe(2)
  })

  test('Given 同一文件同一次回退里有两条 Edit When 回退再撤销 Then blob 取最新前镜像、afterBlob 取回退完成后的最终内容', async () => {
    const sessionId = 'journal-multi-edit'
    const target = join(cwd, 'journal-multi.txt')
    writeFileSync(target, 'v0', 'utf-8')
    await applyMutation({ sessionId, toolCallId: 'call-multi-1', toolName: 'edit', filePath: target, content: 'v1', assistantUuid: 'assistant-1' })
    await applyMutation({ sessionId, toolCallId: 'call-multi-2', toolName: 'edit', filePath: target, content: 'v2', assistantUuid: 'assistant-1' })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })

    expect(readFileSync(target, 'utf-8')).toBe('v0')
    expect(result.filesChanged).toEqual(['journal-multi.txt'])
    expect(result.skipped).toEqual([])

    const entries = readJournal(sessionId)
    expect(entries).toHaveLength(1)
    // blob = 第一条（最高 seq，时间上最新）的前镜像，也就是回退之前的内容，是撤销要写回的目标。
    expect(blobText(sessionId, entries[0]?.blob)).toBe('v2')
    // afterBlob 必须跟着最后一次写盘的结果；停在中间态会让漂移校验拿最终内容比出「又被改动」。
    expect(blobText(sessionId, entries[0]?.afterBlob)).toBe('v0')
    expect(blobText(sessionId, entries[0]?.afterBlob)).toBe(readFileSync(target, 'utf-8'))
    expect(entries[0]?.afterExisted).toBe(true)
    expect(blobFileExists(sessionId, entries[0]?.blob)).toBe(true)
    expect(blobFileExists(sessionId, entries[0]?.afterBlob)).toBe(true)

    const replayed = await replayRestoreJournal({ sessionId, cwd })

    expect(readFileSync(target, 'utf-8')).toBe('v2')
    expect(replayed.filesChanged).toEqual(['journal-multi.txt'])
    expect(replayed.skipped).toEqual([])
    expect(readJournal(sessionId)).toEqual([])
  })

  test('Given 同一文件同一次回退里 Write + Edit + Edit 三条记录 When 回退再撤销 Then 撤销槽仍是最新前镜像配最终内容', async () => {
    const sessionId = 'journal-three-records'
    const target = join(cwd, 'journal-three.txt')
    writeFileSync(target, 'w0', 'utf-8')
    await applyMutation({ sessionId, toolCallId: 'call-t1', toolName: 'write', filePath: target, content: 'w1', assistantUuid: 'assistant-1' })
    await applyMutation({ sessionId, toolCallId: 'call-t2', toolName: 'edit', filePath: target, content: 'w2', assistantUuid: 'assistant-1' })
    await applyMutation({ sessionId, toolCallId: 'call-t3', toolName: 'edit', filePath: target, content: 'w3', assistantUuid: 'assistant-1' })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd })

    expect(readFileSync(target, 'utf-8')).toBe('w0')
    expect(result.filesChanged).toEqual(['journal-three.txt'])
    expect(result.skipped).toEqual([])

    const entries = readJournal(sessionId)
    expect(entries).toHaveLength(1)
    expect(blobText(sessionId, entries[0]?.blob)).toBe('w3')
    expect(blobText(sessionId, entries[0]?.afterBlob)).toBe('w0')
    expect(blobText(sessionId, entries[0]?.afterBlob)).toBe(readFileSync(target, 'utf-8'))

    const replayed = await replayRestoreJournal({ sessionId, cwd })

    expect(readFileSync(target, 'utf-8')).toBe('w3')
    expect(replayed.filesChanged).toEqual(['journal-three.txt'])
    expect(replayed.skipped).toEqual([])
    expect(readJournal(sessionId)).toEqual([])
  })

  testWithGit('Given 同一文件既有 Write 快照又有 shell 命令记录 When 同窗口回退再撤销 Then 撤销写回时间上最新的前镜像', async () => {
    const sessionId = 'journal-shell-mixed'
    const root = join(cwd, 'journal-shell-mixed')
    mkdirSync(root, { recursive: true })
    const target = join(root, 'probe.txt')
    writeFileSync(target, 'p0', 'utf-8')

    // 命令先改一轮（非 git 目录 → dir 模式子树快照），随后同一窗口内 Write 又改一轮。
    await runShellCall(sessionId, root, 'call-shell-1', () => writeFileSync(target, 'p1', 'utf-8'))
    await applyMutation({ sessionId, toolCallId: 'call-shell-write', toolName: 'write', filePath: target, content: 'p2', assistantUuid: 'assistant-1', cwd: root })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: root })

    expect(result.skipped).toEqual([])
    const entries = readJournal(sessionId)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.filePath.endsWith('probe.txt')).toBe(true)
    // 撤销写回的必须是被回退掉的那个最新内容，不是命令执行前更不是更早的前镜像。
    expect(blobText(sessionId, entries[0]?.blob)).toBe('p2')
    // afterBlob 必须等于回退完成后的实际磁盘内容，撤销的漂移校验才认这条槽。
    expect(blobText(sessionId, entries[0]?.afterBlob)).toBe(readFileSync(target, 'utf-8'))

    const replayed = await replayRestoreJournal({ sessionId, cwd: root })

    expect(readFileSync(target, 'utf-8')).toBe('p2')
    expect(replayed.filesChanged).toEqual(['probe.txt'])
    expect(replayed.skipped).toEqual([])
    expect(readJournal(sessionId)).toEqual([])
  })

  test('Given 覆盖更新 afterBlob 让中间态 blob 成了孤儿 When 清理孤儿 blob Then 日志与保留记录仍引用的 blob 不被删', async () => {
    const sessionId = 'journal-orphan-blobs'
    const kept = join(cwd, 'orphan-kept.txt')
    const rolled = join(cwd, 'orphan-rolled.txt')
    await applyMutation({ sessionId, toolCallId: 'call-kept', toolName: 'write', filePath: kept, content: 'K1', assistantUuid: 'assistant-keep' })
    writeFileSync(rolled, 'a0', 'utf-8')
    await applyMutation({ sessionId, toolCallId: 'call-roll-1', toolName: 'edit', filePath: rolled, content: 'a1', assistantUuid: 'assistant-drop' })
    await applyMutation({ sessionId, toolCallId: 'call-roll-2', toolName: 'edit', filePath: rolled, content: 'a2', assistantUuid: 'assistant-drop' })

    // 边界落在保留轮那次写入上：只有回退轮的两条记录被还原。
    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(['assistant-keep']), cwd })

    expect(readFileSync(rolled, 'utf-8')).toBe('a0')
    expect(readFileSync(kept, 'utf-8')).toBe('K1')
    expect(result.filesChanged).toEqual(['orphan-rolled.txt'])
    expect(result.skipped).toEqual([])

    const entries = readJournal(sessionId)
    expect(entries).toHaveLength(1)
    const rollbackBlob = entries[0]?.blob
    const afterBlob = entries[0]?.afterBlob
    expect(blobText(sessionId, rollbackBlob)).toBe('a2')
    expect(blobText(sessionId, afterBlob)).toBe('a0')
    // 撤销写回目标、漂移基准，以及保留轮记录引用的后镜像，都还得在 blobs/ 里。
    expect(blobFileExists(sessionId, rollbackBlob)).toBe(true)
    expect(blobFileExists(sessionId, afterBlob)).toBe(true)
    expect(blobFileExists(sessionId, sha1Hex('K1'))).toBe(true)
    // 中间态 a1 是被消费记录（call-roll-1）的后镜像：写记录不再物理删除，只打 consumedByRewind 标记，
    // 因此它仍被清单引用、blob 必须留着，同一切点才能按标记重放这次还原。
    expect(blobFileExists(sessionId, sha1Hex('a1'))).toBe(true)

    const replayed = await replayRestoreJournal({ sessionId, cwd })

    expect(readFileSync(rolled, 'utf-8')).toBe('a2')
    expect(replayed.filesChanged).toEqual(['orphan-rolled.txt'])
    expect(replayed.skipped).toEqual([])
    expect(readJournal(sessionId)).toEqual([])
    expect(readFileSync(kept, 'utf-8')).toBe('K1')
  })
})

// ===== 跨阶段合并：同一文件在同一次回退窗口里既有 Write/Edit 快照又有命令快照 =====

const mergeSuite = gitAvailable ? describe : describe.skip

mergeSuite('回退窗口内 Write/Edit 与命令快照跨阶段合并', () => {
  afterEach(() => {
    // 用例只压过超时两项，恢复模块默认值，别串到别的用例上。
    setShellSnapshotLimitsForTest({ gitTimeoutMs: 3000, statusTimeoutMs: 8000 })
    clearTrackedCountCacheForTest()
  })

  function gitIn(args: string[], dir: string): string {
    return execFileSync(
      'git',
      ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args],
      { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
  }

  /** 只有一次提交的临时 git 仓库，命令快照会走 git 模式。 */
  function makeGitWorkspace(dir: string, files: Record<string, string>): string {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    gitIn(['init', '-b', 'main'], dir)
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, 'utf-8')
    gitIn(['add', '--', ...Object.keys(files)], dir)
    gitIn(['commit', '-m', 'init'], dir)
    return dir
  }

  testWithGit('Given 命令先改文件、Write 后改同一文件 When 回退 Then 还原到窗口内最早那份前镜像', async () => {
    const sessionId = 'merge-shell-then-write'
    const repo = makeGitWorkspace(join(cwd, 'merge-shell-then-write'), { 'probe.txt': 'p0' })
    const target = join(repo, 'probe.txt')
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, 'p1', 'utf-8')
    })
    await applyMutation({ sessionId, toolCallId: 'call-write', toolName: 'write', filePath: target, content: 'p2', assistantUuid: 'assistant-1', cwd: repo })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 命令那一步的前镜像（git HEAD 里的 p0）时间最早，回退必须一路回到它
    expect(readFileSync(target, 'utf-8')).toBe('p0')
    expect(result.filesChanged).toEqual(['probe.txt（由 git HEAD 还原）'])
    expect(result.skipped).toEqual([])
    // 两条记录都得被消费掉，不能把命令记录无痕留在清单里
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  testWithGit('Given Write 先改文件、命令后改同一文件 When 回退 Then 同样还原到最早那份前镜像', async () => {
    const sessionId = 'merge-write-then-shell'
    const repo = makeGitWorkspace(join(cwd, 'merge-write-then-shell'), { 'probe.txt': 'p0' })
    const target = join(repo, 'probe.txt')
    await applyMutation({ sessionId, toolCallId: 'call-write', toolName: 'write', filePath: target, content: 'p1', assistantUuid: 'assistant-1', cwd: repo })
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, 'p2', 'utf-8')
    })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // Write 的前镜像 p0 更早；命令那份是「命令前已脏」的前镜像，保守不覆回，但两段改动是连续的
    expect(readFileSync(target, 'utf-8')).toBe('p0')
    expect(result.filesChanged).toEqual(['probe.txt'])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.filePath).toBe('probe.txt')
    expect(result.skipped[0]?.reason).toContain('命令前该文件已是改动状态')
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  testWithGit('Given 同一文件被目录快照、git 命令和 Write 三家改过 When 回退 Then 回到最早前镜像并报保守原因', async () => {
    const sessionId = 'merge-three-stages'
    const outer = join(cwd, 'merge-three-stages-outer')
    rmSync(outer, { recursive: true, force: true })
    mkdirSync(outer, { recursive: true })
    // 仓库嵌在非 git 的 outer 下：外层命令走 dir 模式，仓库内的命令走 git 模式
    const repo = makeGitWorkspace(join(outer, 'repo'), { 'x.txt': 'p0' })
    const target = join(repo, 'x.txt')

    await runShellCall(sessionId, outer, 'call-dir', () => {
      writeFileSync(target, 's1', 'utf-8')
    })
    await runShellCall(sessionId, repo, 'call-git', () => {
      writeFileSync(target, 'g1', 'utf-8')
    })
    await applyMutation({ sessionId, toolCallId: 'call-write', toolName: 'write', filePath: target, content: 'w1', assistantUuid: 'assistant-1', cwd: repo })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: outer })

    expect(readFileSync(target, 'utf-8')).toBe('p0')
    expect(result.filesChanged).toHaveLength(1)
    expect(result.filesChanged[0]).toContain('x.txt')
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.reason).toContain('命令前该文件已是改动状态')
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  testWithGit('Given 历史 Edit 发生在命令之前 When 回退 Then 还原到历史 Edit 之前的内容而不是命令前镜像', async () => {
    const sessionId = 'merge-replay-before-shell'
    const repo = makeGitWorkspace(join(cwd, 'merge-replay-before-shell'), { 'probe.txt': 'base' })
    const target = join(repo, 'probe.txt')
    // 历史 Edit（被丢弃那段消息里的 tool_use，没有快照记录）先把 base 改成 mid
    writeFileSync(target, 'mid', 'utf-8')
    // 随后命令把 mid 改成 final：命令快照记下的前镜像只是中间态 mid
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, 'final', 'utf-8')
    })

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd: repo,
      droppedMessages: [
        ...toolCallMessages('call-edit', 'edit', { path: target, edits: [{ oldText: 'base', newText: 'mid' }] }),
        ...toolCallMessages('call-shell', 'bash', { command: 'echo hi' }),
      ],
    })

    // tool_call 出现序号把历史 Edit 排在命令之前，链的最早前镜像就是 base
    expect(readFileSync(target, 'utf-8')).toBe('base')
    expect(result.filesChanged[0]).toContain('probe.txt')
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  testWithGit('Given 历史 Edit 发生在命令之后 When 回退 Then 先逆重放 Edit 再回到命令前镜像', async () => {
    const sessionId = 'merge-replay-after-shell'
    const repo = makeGitWorkspace(join(cwd, 'merge-replay-after-shell'), { 'probe.txt': 'p0' })
    const target = join(repo, 'probe.txt')
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, 'p1', 'utf-8')
    })
    // 命令之后模型又用 Edit 把 p1 改成 p2（同样没有快照记录）
    writeFileSync(target, 'p2', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd: repo,
      droppedMessages: [
        ...toolCallMessages('call-shell', 'bash', { command: 'echo hi' }),
        ...toolCallMessages('call-edit', 'edit', { path: target, edits: [{ oldText: 'p1', newText: 'p2' }] }),
      ],
    })

    // 链按位置从后往前推：先逆重放 Edit 回到 p1，再用命令快照回到 p0
    expect(readFileSync(target, 'utf-8')).toBe('p0')
    expect(result.filesChanged[0]).toContain('probe.txt')
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  testWithGit('Given 清单里有条记录找不到对应 tool_call When 与有位置的历史 Edit 合并 Then 按记录顺序合并并写明位置未知', async () => {
    const sessionId = 'merge-unknown-position'
    const repo = makeGitWorkspace(join(cwd, 'merge-unknown-position'), { 'probe.txt': 'p0' })
    const target = join(repo, 'probe.txt')
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, 'p1', 'utf-8')
    })
    writeFileSync(target, 'p2', 'utf-8')

    const result = await restoreFilesAfterMutation({
      sessionId,
      retainedAssistantUuids: new Set(),
      cwd: repo,
      // 只给历史 Edit 的 tool_use：命令记录 call-shell 在这条轴上找不到位置
      droppedMessages: toolCallMessages('call-edit', 'edit', { path: target, edits: [{ oldText: 'p1', newText: 'p2' }] }),
    })

    expect(readFileSync(target, 'utf-8')).toBe('p0')
    const note = result.skipped.find((item) => item.reason.includes('位置未知'))
    expect(note?.reason).toContain('位置未知，按记录顺序合并')
  })

  testWithGit('Given 命令快照漂移让链停在最新一步 When 回退 Then 更早那步的前镜像落到 pending/ 并给出路径', async () => {
    const sessionId = 'merge-chain-stopped-pending'
    const repo = makeGitWorkspace(join(cwd, 'merge-chain-stopped-pending'), { 'probe.txt': 'p0' })
    const target = join(repo, 'probe.txt')
    // 命令执行前该文件已被用户改成 dirty（命令快照因此把前镜像存成 blob）
    writeFileSync(target, 'dirty', 'utf-8')
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, 'p1', 'utf-8')
    })
    await applyMutation({ sessionId, toolCallId: 'call-write', toolName: 'write', filePath: target, content: 'p2', assistantUuid: 'assistant-1', cwd: repo })
    // 回退前用户又手工改了一次：最新那步（Write）的后镜像对不上，链只能停在原地
    writeFileSync(target, '用户手工改的', 'utf-8')

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 停在用户改过的状态不硬回，但更早那份命令前镜像必须给个能取回的地方
    expect(readFileSync(target, 'utf-8')).toBe('用户手工改的')
    const note = result.skipped.find((item) => item.reason.includes('可从这里取回'))
    expect(note).toBeDefined()
    const pendingDir = join(resolveAgentFileSnapshotsDir(sessionId), 'pending')
    expect(existsSync(pendingDir)).toBe(true)
    const stashed = readdirSync(pendingDir).filter((name) => name !== 'index.jsonl')
    expect(stashed.length).toBeGreaterThan(0)
    // 取回来的就是命令执行前那份 dirty 内容
    expect(readFileSync(join(pendingDir, stashed[0]!), 'utf-8')).toBe('dirty')
  })

  testWithGit('Given 命令快照因超时没存前镜像、Write 能还原 When 回退 Then 按 Write 还原且未快照照实上报', async () => {
    const sessionId = 'merge-shell-not-snapshotted'
    const repo = makeGitWorkspace(join(cwd, 'merge-shell-not-snapshotted'), { 'probe.txt': 'p0' })
    const target = join(repo, 'probe.txt')
    setShellSnapshotLimitsForTest({ gitTimeoutMs: 1, statusTimeoutMs: 1 })
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, 'p1', 'utf-8')
    })
    setShellSnapshotLimitsForTest({ gitTimeoutMs: 3000, statusTimeoutMs: 8000 })
    await applyMutation({ sessionId, toolCallId: 'call-write', toolName: 'write', filePath: target, content: 'p2', assistantUuid: 'assistant-1', cwd: repo })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 命令那一步没有前镜像，只能回到 Write 的前镜像，但那一步必须出现在 skipped 里
    expect(readFileSync(target, 'utf-8')).toBe('p1')
    expect(result.filesChanged).toEqual(['probe.txt'])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.reason).toContain('命令前的文件状态未快照')
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  testWithGit('Given 命令前文件已脏且保守不覆回、Write 能还原 When 回退 Then 按 Write 还原并报保守原因', async () => {
    const sessionId = 'merge-shell-dirty-conservative'
    const repo = makeGitWorkspace(join(cwd, 'merge-shell-dirty-conservative'), { 'probe.txt': 'HEAD 版本' })
    const target = join(repo, 'probe.txt')
    writeFileSync(target, '用户手工改的内容', 'utf-8')
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, '命令改过的内容', 'utf-8')
    })
    await applyMutation({ sessionId, toolCallId: 'call-write', toolName: 'write', filePath: target, content: 'Write 改过的内容', assistantUuid: 'assistant-1', cwd: repo })

    const result = await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })

    // 保守：命令前已脏的那份不覆回；Write 的前镜像照样还原
    expect(readFileSync(target, 'utf-8')).toBe('命令改过的内容')
    expect(result.filesChanged).toEqual(['probe.txt'])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.filePath).toBe('probe.txt')
    expect(result.skipped[0]?.reason).toContain('命令前该文件已是改动状态')
    expect(readManifest(sessionId).filter((record) => !record.consumedByRewind)).toEqual([])
  })

  testWithGit('Given 混合窗口回退完成 When 撤销恢复 Then 写回回退前内容且 afterBlob 是最终内容', async () => {
    const sessionId = 'merge-undo'
    const repo = makeGitWorkspace(join(cwd, 'merge-undo'), { 'probe.txt': 'p0' })
    const target = join(repo, 'probe.txt')
    await runShellCall(sessionId, repo, 'call-shell', () => {
      writeFileSync(target, 'p1', 'utf-8')
    })
    await applyMutation({ sessionId, toolCallId: 'call-write', toolName: 'write', filePath: target, content: 'p2', assistantUuid: 'assistant-1', cwd: repo })

    await restoreFilesAfterMutation({ sessionId, retainedAssistantUuids: new Set(), cwd: repo })
    expect(readFileSync(target, 'utf-8')).toBe('p0')

    const entries = readJournal(sessionId)
    expect(entries).toHaveLength(1)
    // 撤销写回的必须是回退之前的最新内容，afterBlob 是回退完成后的最终内容
    expect(blobText(sessionId, entries[0]?.blob)).toBe('p2')
    expect(blobText(sessionId, entries[0]?.afterBlob)).toBe('p0')

    const undone = await replayRestoreJournal({ sessionId, cwd: repo })
    expect(readFileSync(target, 'utf-8')).toBe('p2')
    expect(undone.filesChanged).toEqual(['probe.txt'])
    expect(undone.skipped).toEqual([])
  })
})
