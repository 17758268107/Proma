/**
 * Bot 任务写权租约（Stage D 强行移植 · D4）
 *
 * 官方 `task-writer.ts`：账号任务根目录下建 `.writers/<pid>-<uuid>` 独占文件（wx），
 * 作为"同一账号只有一个进程可写任务"的租约。`canWriteBotTasks(root)` 作为写闸门
 * 注入 task-store（store.writable()/requireWriter()），租约文件在进程退出时释放。
 *
 * 只做本地 fs 操作，无 D5/D6/D7 依赖。
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

interface Lease {
  file: string
  fd: number
}

/** 租约文件仍由本进程持有（未链接、未改写、同 inode）。 */
function owns(lease: Lease): boolean {
  try {
    if (realpathSync.native(dirname(lease.file)) !== dirname(lease.file)) return false
    const st = lstatSync(lease.file, { bigint: true })
    const expected = fstatSync(lease.fd, { bigint: true })
    return (
      st.isFile() &&
      st.nlink === 1n &&
      st.size === 0n &&
      st.ino !== 0n &&
      st.dev === expected.dev &&
      st.ino === expected.ino
    )
  } catch {
    return false
  }
}

function drop(lease: Lease): void {
  try {
    if (owns(lease)) unlinkSync(lease.file)
  } catch {
    /* ignore */
  }
  try {
    closeSync(lease.fd)
  } catch {
    /* ignore */
  }
}

/** 清理"进程已死"留下的僵尸租约；返回是否删除。 */
function clearDead(dir: string, name: string): boolean {
  const match = /^([1-9][0-9]{0,9})-[0-9a-f]{32}$/.exec(name)
  if (!match || Number(match[1]) > 2147483647) return false
  try {
    process.kill(Number(match[1]), 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false
  }
  try {
    const file = join(dir, name)
    const st = lstatSync(file)
    if (!st.isFile() || st.nlink !== 1 || st.size !== 0) return false
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

const writers = new Map<string, Lease>()

/** 账号任务根目录是否可由本进程写入（拿到写权租约）。 */
export function canWriteBotTasks(accountTasksRoot: string): boolean {
  try {
    mkdirSync(accountTasksRoot, { recursive: true, mode: 0o700 })
    if (!lstatSync(accountTasksRoot).isDirectory()) return false
    const dir = join(realpathSync.native(accountTasksRoot), '.writers')
    const held = writers.get(dir)
    if (held) return owns(held)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir) return false
    const name = `${process.pid}-${randomUUID().replace(/-/g, '')}`
    const file = join(dir, name)
    const lease: Lease = { file, fd: openSync(file, 'wx', 0o600) }
    try {
      const entries = readdirSync(dir)
      if (!entries.includes(name) || entries.some((other) => other !== name && !clearDead(dir, other)) || !owns(lease)) {
        return false
      }
      writers.set(dir, lease)
      return true
    } finally {
      if (!writers.has(dir)) drop(lease)
    }
  } catch {
    return false
  }
}

/** 释放本进程持有的全部写权租约（进程退出时自动调用）。 */
export function releaseBotTaskWriters(): void {
  for (const lease of writers.values()) drop(lease)
  writers.clear()
}

process.once('exit', releaseBotTaskWriters)
