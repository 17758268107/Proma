/**
 * Bot 任务历史检索（Stage D 强行移植 · D4）
 *
 * 官方 `task-history.ts`：把任务列表分页/过滤成给 Agent 的一页文本
 * （list_tasks 工具的返回）。scope=current 读工作集当前行，
 * scope=history 直接扫盘逐个 parseTask；支持 query / from / to / cursor 分页。
 *
 * host 由调用方（D8 工具装配）注入，本文件只依赖 D1 类型 + task-core + BotStore，
 * 不 import 工具框架（D6）；返回纯字符串。taskListSchema 的校验交给调用方，
 * args 这里按宽松结构处理。
 */

import { createHash } from 'node:crypto'
import { lstat, opendir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TASK_ID_PATTERN, type TaskCurrentRow } from '../../../types/bot/task'
import type { BotStore } from './bot-store'
import { isTaskArchived, parseTask } from './task-core'

export interface TaskListArgs {
  scope?: 'current' | 'history'
  query?: string
  from?: string
  to?: string
  limit?: number
  cursor?: string
}

export interface TaskHistoryHost {
  store: BotStore
  ownerId: string
  botId: string
  signal?: AbortSignal
  now: number
  current: () => readonly TaskCurrentRow[]
  library?: { listDelivered: (botId: string) => Array<{ taskId?: string; name: string }> }
}

function bound(text: string | undefined, end: boolean): number {
  if (!text) return end ? Infinity : -Infinity
  const day = /^\d{4}-\d{2}-\d{2}$/.test(text)
  const value = Date.parse(day ? `${text}T${end ? '23:59:59.999' : '00:00:00'}` : text)
  if (!Number.isFinite(value) || (day && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) !== text)) {
    throw new Error('任务检索日期无效。')
  }
  return value
}

export async function listTaskSummaries(host: TaskHistoryHost, args: TaskListArgs): Promise<string> {
  const { store, ownerId, botId, signal, now } = host
  signal?.throwIfAborted()
  store.get(ownerId, botId)
  const scope = args.scope ?? 'current'
  const limit = args.limit ?? 10
  const query = args.query?.trim().toLowerCase() ?? ''
  const from = bound(args.from, false)
  const to = bound(args.to, true)
  if (from > to || !Number.isInteger(limit) || limit < 1 || limit > 30 || query.length > 120) {
    throw new Error('任务检索范围无效。')
  }
  const key = createHash('sha256').update(JSON.stringify([ownerId, botId, scope, query, from, to])).digest('hex').slice(0, 24)
  let ceiling = Math.min(to, now)
  let before = Infinity
  let last = ''
  if (args.cursor) {
    const match = /^([0-9a-f]{24}):(\d{1,16}):(\d{1,16}):(task_[a-f0-9]{8})$/.exec(args.cursor)
    if (!match || match[1] !== key || Number(match[2]) > ceiling || Number(match[3]) > Number(match[2])) {
      throw new Error('任务分页游标已失效，请重新查找。')
    }
    ceiling = Number(match[2])
    before = Number(match[3])
    last = match[4]!
  }
  const files = new Map<string, string>()
  if (query && scope === 'history') {
    for (const item of host.library?.listDelivered(botId) ?? []) {
      if (item.taskId && item.name.toLowerCase().includes(query)) files.set(item.taskId, item.name)
    }
  }
  const page: Array<{ id: string; time: number; line: string }> = []
  function collect(row: TaskCurrentRow, archived = false): void {
    const time = Date.parse(row.lastMeaningfulAt)
    if (time < from || time > ceiling || time > before || (time === before && row.id >= last)) return
    const file = files.get(row.id)
    if (query && !file && !`${row.title ?? ''} ${row.goal}`.toLowerCase().includes(query)) return
    const label = [row.title, row.goal, file]
      .filter(Boolean)
      .map((text) => text?.replace(/[\s<>]+/g, ' ').slice(0, 80))
      .join(' · ')
    const line = `· ${row.id} ${row.status}${archived ? ' 已归档' : ''}${row.lane ? ' 问答' : ''} ${row.lastMeaningfulAt} ${label || '需求研究中'}`
    page.push({ id: row.id, time, line })
    page.sort((a, b) => b.time - a.time || b.id.localeCompare(a.id))
    if (page.length > limit + 1) page.pop()
  }
  if (scope === 'current') {
    for (const row of host.current()) collect(row)
  } else {
    const root = store.taskRoot(ownerId, botId)
    const entries = await opendir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (entries) {
      for await (const entry of entries) {
        signal?.throwIfAborted()
        if (!entry.isDirectory() || !TASK_ID_PATTERN.test(entry.name)) continue
        if (store.taskRoot(ownerId, botId) !== root || store.isRemovalInFlight(ownerId, botId)) throw new Error('任务目录已变更。')
        try {
          const dir = join(root, entry.name)
          const path = join(dir, 'task.json')
          if (!(await lstat(dir)).isDirectory() || !(await lstat(path)).isFile()) continue
          const task = parseTask(JSON.parse(await readFile(path, { encoding: 'utf8', signal })))
          if (task.botId !== botId || task.id !== entry.name) continue
          collect({ id: task.id, status: task.status, goal: task.goal, title: task.title, lane: task.lane, lastMeaningfulAt: task.lastMeaningfulAt }, isTaskArchived(task, now))
        } catch (error) {
          signal?.throwIfAborted()
          const code = (error as NodeJS.ErrnoException).code
          if (code && code !== 'ENOENT') throw error
        }
      }
    }
  }
  signal?.throwIfAborted()
  store.get(ownerId, botId)
  const lines = page.slice(0, limit).map((item) => item.line)
  const tail = page[limit - 1]
  if (page.length > limit && tail) lines.push(`下一页 cursor=${key}:${ceiling}:${tail.time}:${tail.id}`)
  return lines.join('\n') || '没有匹配的任务。'
}
