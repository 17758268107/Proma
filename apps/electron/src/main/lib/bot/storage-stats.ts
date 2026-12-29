/**
 * Bot 存储用量统计（Stage D 强行移植 · 对齐官方 BOT_IPC.storageStats）
 *
 * 官方 slice：`src/main/lib/bot/storage-stats.ts` 的 `scanBotStorage`（main.cjs L40813）。
 * 官方按 kind-first 布局（`bots/{sessions,work,agent,library,tasks}/<botId>`）逐层校验
 * realpath、按硬链接 (dev:ino) 去重，并额外扫每个 Bot 的持久化浏览器分区。
 *
 * 本地差异（都是布局/能力差异，不是语义删减）：
 * - 目录是 bot-first：`~/.proma/bots/<ownerId>/<botId>/{sessions,work,agent,library,tasks}`
 *   （见 config-paths.ts 的 getBotDir），所以归类按 Bot 目录下的第一层子目录名；
 * - 本地 Bot 窗口不挂 `persist:bot:<id>` 分区（bot-chat-window 用默认 session），
 *   因此 `browser` 恒 0，字段保留以对齐官方返回结构；
 * - 官方用 getAccountDataRoot(configRoot, owner) + 云会话 signal，本地用
 *   getBotsOwnerDir(owner) + 调用方给的 AbortSignal（可省略）。
 * 返回结构与官方一一对应，界面（设置 → 存储）可以照官方形状渲染。
 */

import { lstat, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { getBotsOwnerDir } from '../config-paths'
import { BOT_ID_PATTERN } from '../../../types/bot/proma-bot'
import { TASK_ID_PATTERN } from '../../../types/bot/task'

/** 分类字节数（官方 bytes 的六个桶，名字保持一致）。 */
export interface BotStorageBytes {
  taskWork: number
  taskData: number
  library: number
  sessions: number
  routines: number
  other: number
}

/** 单任务用量行（官方 tasks 元素）。 */
export interface BotStorageTaskRow {
  botId: string
  taskId: string
  workBytes: number
  totalBytes: number
}

/** 官方 scanBotStorage 的返回结构。 */
export interface BotStorageStats {
  bytes: BotStorageBytes
  browser: { data: number; cache: number }
  totalBytes: number
  tasks: BotStorageTaskRow[]
  /** 扫描过程中遇到无法读取的条目（官方 incomplete = errors > 0）。 */
  incomplete: boolean
  /** 既不是目录也不是普通文件的条目数（管道、socket 等）。 */
  skipped: number
  errors: number
  /** 同一硬链接被重复计入前扣掉的次数。 */
  deduplicated: number
  calculatedAt: number
}

/** 一个条目的归属：分类 + 可选任务行（官方 attribution 的输出）。 */
type Target = { category: keyof BotStorageBytes; task?: string }

/** Bot 目录第一层子目录名 → 分类（官方 categoryOf 的本地版；未知目录归 other）。 */
function categoryOf(segment: string): keyof BotStorageBytes {
  switch (segment) {
    case 'library':
      return 'library'
    case 'sessions':
      return 'sessions'
    case 'work':
      return 'taskWork'
    case 'tasks':
      return 'taskData'
    case 'routines':
      return 'routines'
    default:
      return 'other'
  }
}

/** 硬链接去重时"哪一处更该保留"的优先级（官方 priority 顺序）。 */
const PRIORITY: Array<keyof BotStorageBytes> = ['library', 'taskWork', 'taskData', 'sessions', 'routines', 'other']

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * 扫某个 owner 的本地 Bot 目录，给出体积统计。
 *
 * @param owner 本地固定 'local'（LOCAL_BOT_OWNER），由 IPC 层注入
 * @param signal 可选中断信号（官方 getCloudSessionSignal 的本地替身）
 */
export async function scanBotStorage(owner: string, signal?: AbortSignal): Promise<BotStorageStats> {
  const bytes: BotStorageBytes = { taskWork: 0, taskData: 0, library: 0, sessions: 0, routines: 0, other: 0 }
  // 本地 Bot 窗口没有独立持久化分区，字段按官方结构保留为 0。
  const browser = { data: 0, cache: 0 }
  const tasks = new Map<string, BotStorageTaskRow>()
  const linked = new Map<string, Target & { size: number }>()
  let skipped = 0
  let errors = 0
  let deduplicated = 0

  const abort = (): void => signal?.throwIfAborted()

  /** 记账：分类累加，顺带刷新对应任务行。 */
  function accountFile(target: Target, size: number): void {
    bytes[target.category] += size
    const row = target.task ? tasks.get(target.task) : undefined
    if (!row) return
    row.totalBytes += size
    if (target.category === 'taskWork') row.workBytes += size
  }

  /** 计入一个普通文件（含官方 nlink > 1 的硬链接去重）。 */
  function accountFileByStat(target: Target, stat: { size: number; nlink: number; dev: number; ino: number }): void {
    const size = stat.size
    if (stat.nlink > 1) {
      const key = `${stat.dev}:${stat.ino}`
      const previous = linked.get(key)
      if (previous) {
        deduplicated++
        const diff = PRIORITY.indexOf(previous.category) - PRIORITY.indexOf(target.category)
        if (diff < 0 || (diff === 0 && (previous.task ?? '~') <= (target.task ?? '~'))) return
        accountFile(previous, -previous.size)
      }
      linked.set(key, { ...target, size })
    }
    accountFile(target, size)
  }

  /** 递归统计一个目录里的普通文件。 */
  async function walk(dir: string, target: Target): Promise<void> {
    let handle: Awaited<ReturnType<typeof opendir>> | undefined
    try {
      handle = await opendir(dir)
    } catch (error) {
      if (!missing(error)) errors++
      return
    }
    for await (const entry of handle) {
      abort()
      const path = join(dir, entry.name)
      let stat
      try {
        stat = await lstat(path)
      } catch {
        errors++
        continue
      }
      if (stat.isDirectory()) {
        await walk(path, target)
        continue
      }
      if (!stat.isFile()) {
        skipped++
        continue
      }
      accountFileByStat(target, stat)
    }
  }

  /** `tasks/<taskId>/` 逐任务建一行（官方按 botId/taskId 归因）。 */
  async function walkTasks(botId: string, dir: string): Promise<void> {
    let handle: Awaited<ReturnType<typeof opendir>> | undefined
    try {
      handle = await opendir(dir)
    } catch (error) {
      if (!missing(error)) errors++
      return
    }
    for await (const entry of handle) {
      abort()
      let stat
      try {
        stat = await lstat(join(dir, entry.name))
      } catch {
        errors++
        continue
      }
      if (!stat.isDirectory() || !TASK_ID_PATTERN.test(entry.name)) continue
      const task = `${botId}/${entry.name}`
      if (!tasks.has(task)) tasks.set(task, { botId, taskId: entry.name, workBytes: 0, totalBytes: 0 })
      await walk(join(dir, entry.name), { category: 'taskData', task })
    }
  }

  const root = getBotsOwnerDir(owner)
  let rootHandle: Awaited<ReturnType<typeof opendir>> | undefined
  try {
    rootHandle = await opendir(root)
  } catch (error) {
    if (!missing(error)) errors++
  }
  for await (const entry of rootHandle ?? []) {
    abort()
    const botDir = join(root, entry.name)
    let stat
    try {
      stat = await lstat(botDir)
    } catch {
      errors++
      continue
    }
    if (!stat.isDirectory()) continue
    // 非 bot_xxxxxxxx 目录（本地扩展的杂项目录）整体算 other。
    if (!BOT_ID_PATTERN.test(entry.name)) {
      await walk(botDir, { category: 'other' })
      continue
    }
    let botHandle: Awaited<ReturnType<typeof opendir>> | undefined
    try {
      botHandle = await opendir(botDir)
    } catch (error) {
      if (!missing(error)) errors++
      continue
    }
    for await (const child of botHandle) {
      abort()
      const childPath = join(botDir, child.name)
      const category = categoryOf(child.name)
      let childStat
      try {
        childStat = await lstat(childPath)
      } catch {
        errors++
        continue
      }
      if (!childStat.isDirectory()) {
        if (childStat.isFile()) accountFile({ category }, childStat.size)
        else skipped++
        continue
      }
      if (category === 'taskData') {
        await walkTasks(entry.name, childPath)
        continue
      }
      await walk(childPath, { category })
    }
  }

  abort()
  return {
    bytes,
    browser,
    totalBytes: Object.values(bytes).reduce((sum, value) => sum + value, 0),
    tasks: [...tasks.values()].sort(
      (a, b) => b.totalBytes - a.totalBytes || a.botId.localeCompare(b.botId) || a.taskId.localeCompare(b.taskId),
    ),
    incomplete: errors > 0,
    skipped,
    errors,
    deduplicated,
    calculatedAt: Date.now(),
  }
}
