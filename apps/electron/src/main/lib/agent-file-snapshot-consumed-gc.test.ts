import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_CONSUMED_SNAPSHOT_RECORDS,
  getConsumedRetentionLimit,
  loadSnapshotState,
  persistManifest,
  pruneConsumedSnapshotRecords,
  setConsumedRetentionLimitForTest,
  writeBlob,
  type FileSnapshotRecord,
} from './agent-file-snapshot'
import { resolveAgentFileSnapshotsDir } from './config-paths'

// L8 的无界增长回收：被某次回退消费掉的记录（consumedByRewind），以及只被它引用的 blob，
// 要在「新回退消费了不同切点」「超出每会话上限」这类安全时机从最旧已消费记录开始清；
// 未消费的记录一律不删，仍被任何记录/日志引用的 blob 一律不删。
const originalConfigDir = process.env.PROMA_CONFIG_DIR
const ROOT = mkdtempSync(join(tmpdir(), 'proma-gc-'))
process.env.PROMA_CONFIG_DIR = join(ROOT, 'config')
mkdirSync(process.env.PROMA_CONFIG_DIR, { recursive: true })

afterEach(() => {
  // 上限是模块级可变状态，不清回默认值会把「已消费记录」在后面的文件里删光（L8 可重复回退会炸）。
  setConsumedRetentionLimitForTest(MAX_CONSUMED_SNAPSHOT_RECORDS)
})

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
})

const blobPathOf = (sessionId: string, hash: string): string =>
  join(resolveAgentFileSnapshotsDir(sessionId), 'blobs', `${hash}.bin`)

/** 手工铺一份 manifest：每条记录可选带前镜像 blob、是否已消费、属于哪个切点。返回每条记录的 blob（无则空串）。 */
function seedRecords(
  sessionId: string,
  entries: Array<{ pre?: string; consumed?: boolean; cut?: string }>,
): string[] {
  const hashes: string[] = []
  const state = loadSnapshotState(sessionId)
  state.records = entries.map((entry, index) => {
    const hash = entry.pre === undefined ? '' : writeBlob(sessionId, Buffer.from(entry.pre, 'utf-8'))
    hashes.push(hash)
    // 可选字段逐个赋值：这个包开了 exactOptionalPropertyTypes，展开成 `x?: T | undefined` 会被判不合法。
    const record: FileSnapshotRecord = {
      seq: index + 1,
      toolCallId: `call-${index + 1}`,
      toolName: 'write',
      filePath: join(ROOT, `f${index + 1}.txt`),
      assistantUuid: `uuid-${index + 1}`,
      existed: true,
      committed: true,
    }
    if (hash) record.preBlob = hash
    if (entry.consumed) {
      record.consumedByRewind = 'rewind-1'
      record.consumedByCut = entry.cut ?? 'cut-current'
    }
    return record
  })
  persistManifest(sessionId, state)
  return hashes
}

describe('已消费快照记录的回收', () => {
  test('Given 默认上限 When 读常量 Then 每会话已消费记录上限是 500', () => {
    expect(MAX_CONSUMED_SNAPSHOT_RECORDS).toBe(500)
    expect(getConsumedRetentionLimit()).toBe(500)
  })

  test('Given 已消费记录没超上限也没有别的切点 When 回收 Then 一条都不删', () => {
    const sessionId = 'gc-under-limit'
    const hashes = seedRecords(sessionId, [
      { pre: 'v1\n', consumed: true },
      { pre: 'v2\n', consumed: true },
      { pre: 'v3\n' },
    ])
    setConsumedRetentionLimitForTest(2)
    const result = pruneConsumedSnapshotRecords(sessionId)
    expect(result.removedRecords).toBe(0)
    expect(loadSnapshotState(sessionId).records.map((record) => record.seq)).toEqual([1, 2, 3])
    expect(existsSync(blobPathOf(sessionId, hashes[0]!))).toBe(true)
  })

  test('Given 已消费记录超过上限 When 回收 Then 从最旧已消费记录开始清，未消费记录一律不动', () => {
    const sessionId = 'gc-over-limit'
    const hashes = seedRecords(sessionId, [
      { pre: 'a\n', consumed: true },
      { pre: 'b\n', consumed: true },
      { pre: 'c\n', consumed: true },
      { pre: 'd\n' },
    ])
    setConsumedRetentionLimitForTest(2)
    const result = pruneConsumedSnapshotRecords(sessionId)
    expect(result.removedRecords).toBe(1)
    const rest = loadSnapshotState(sessionId).records
    expect(rest.map((record) => record.seq)).toEqual([2, 3, 4])
    // 最旧那条被清掉，只被它引用的 blob 也随之回收；未消费记录的 blob 必须还在。
    expect(existsSync(blobPathOf(sessionId, hashes[0]!))).toBe(false)
    expect(existsSync(blobPathOf(sessionId, hashes[3]!))).toBe(true)
  })

  test('Given 旧切点的已消费记录 When 按新切点回收 Then 旧切点整批清掉（不受上限限制）', () => {
    const sessionId = 'gc-other-cut'
    seedRecords(sessionId, [
      { pre: 'old1\n', consumed: true, cut: 'cut-old' },
      { pre: 'old2\n', consumed: true, cut: 'cut-old' },
      { pre: 'new1\n', consumed: true, cut: 'cut-new' },
      { pre: 'new2\n', consumed: true, cut: 'cut-new' },
    ])
    setConsumedRetentionLimitForTest(500)
    const result = pruneConsumedSnapshotRecords(sessionId, { keepCut: 'cut-new' })
    expect(result.removedRecords).toBe(2)
    const rest = loadSnapshotState(sessionId).records
    expect(rest.map((record) => record.seq)).toEqual([3, 4])
    expect(rest.every((record) => record.consumedByCut === 'cut-new')).toBe(true)
  })

  test('Given 两条记录共用同一个 blob When 回收已消费那条 Then 仍被引用的 blob 不许删', () => {
    const sessionId = 'gc-shared-blob'
    const hashes = seedRecords(sessionId, [
      { pre: 'same\n', consumed: true },
      { pre: 'same\n' },
    ])
    expect(hashes[0]).toBe(hashes[1])
    setConsumedRetentionLimitForTest(0)
    const result = pruneConsumedSnapshotRecords(sessionId)
    expect(result.removedRecords).toBe(1)
    expect(loadSnapshotState(sessionId).records.map((record) => record.seq)).toEqual([2])
    expect(existsSync(blobPathOf(sessionId, hashes[0]!))).toBe(true)
  })
})
