/**
 * Bot 任务工作集（Stage D 强行移植 · D4）
 *
 * 官方 `task-working-set.ts`：把落盘任务"投影"成 D8/侧栏直接消费的运行视图——
 * 活跃行（open）、最近行（recent，最多 2）、决策卡（decisionRows）、
 * 失败汇报（failedReports）、到期堆（deadlines）、watch/recover 集合、上下文块（context）。
 * `publish(task)` 是唯一写入口（task-store 每次落盘后调用）。
 *
 * 对齐 D3 `InjectedWorkingSet`（open/failedReports/decisionRows/watchIds），
 * 并额外提供 context/current/activities/due（runtime 消费）。纯内存投影，无 D5/D6/D7 依赖。
 */

import type {
  BotTask,
  TaskActivity,
  TaskCurrentRow,
  TaskDecisionCard,
  TaskDecisionRecord,
  TaskFailedReport,
  TaskWait,
  TaskWorkingRow,
} from '../../../types/bot/task'
import {
  REPORT_MAX_ATTEMPTS,
  TASK_WAIT_MS,
  WAITING_VISIBLE_MS,
  decisionRowId,
  describeTaskActivity,
  isTerminal,
  reportRetryAt,
  taskArchiveTime,
  taskSummaryLine,
} from './task-core'

interface DeadlineItem {
  id: string
  at: number
}

/** 最小堆：按到期时刻维护"下一个该巡检/重试"的任务 id。 */
class Deadlines {
  private heap: DeadlineItem[] = []
  private positions = new Map<string, number>()

  private put(index: number, item: DeadlineItem): void {
    this.heap[index] = item
    this.positions.set(item.id, index)
  }

  set(id: string, at: number): void {
    const index = this.positions.get(id)
    let i = index ?? this.heap.length
    let item: DeadlineItem = { id, at }
    if (!Number.isFinite(at)) {
      if (index === undefined) return
      this.positions.delete(id)
      const tail = this.heap.pop()!
      if (tail.id === id) return
      item = tail
    }
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2)
      if (this.heap[parent]!.at <= item.at) break
      this.put(i, this.heap[parent]!)
      i = parent
    }
    while (2 * i + 1 < this.heap.length) {
      let child = 2 * i + 1
      if (this.heap[child + 1] && this.heap[child + 1]!.at < this.heap[child]!.at) child++
      if (this.heap[child]!.at >= item.at) break
      this.put(i, this.heap[child]!)
      i = child
    }
    this.put(i, item)
  }

  /** 只读遍历到期子树：处理失败的候选下次仍在。 */
  due(now: number): string[] {
    const ids: string[] = []
    const visit = (index: number): void => {
      const item = this.heap[index]
      if (!item || item.at > now) return
      ids.push(item.id)
      visit(index * 2 + 1)
      visit(index * 2 + 2)
    }
    visit(0)
    return ids
  }
}

interface DecisionCardRow extends TaskDecisionCard {
  /** decisionRows 去重/排序用的行标识 */
  rowId: string
  waitingSince: string
}

function newest(a: TaskWorkingRow, b: TaskWorkingRow): number {
  return Date.parse(b.lastMeaningfulAt) - Date.parse(a.lastMeaningfulAt) || b.id.localeCompare(a.id)
}

export class TaskWorkingSet {
  private cards = new Map<string, DecisionCardRow[]>()
  private active = new Map<string, TaskWorkingRow>()
  private recent = new Map<string, TaskWorkingRow>()
  private pending = new Map<string, string[]>()
  private failed = new Map<string, TaskFailedReport[]>()
  private deadlines = new Deadlines()
  private latest: TaskWorkingRow[] | undefined
  private removed = 0

  readonly watchIds = new Set<string>()
  readonly recoverIds = new Set<string>()

  get removals(): number {
    return this.removed
  }

  /** 已回答的决策卡投影（按 anchor/waitingSince/id 排序）。 */
  decisionRows(): TaskDecisionCard[] {
    const rows = new Map<string, DecisionCardRow>()
    for (const group of this.cards.values()) {
      for (const row of group) {
        if (!rows.get(row.rowId)?.answer) rows.set(row.rowId, row)
      }
    }
    return [...rows.values()].sort(
      (a, b) =>
        (a.anchor ?? 0) - (b.anchor ?? 0) ||
        a.waitingSince.localeCompare(b.waitingSince) ||
        a.rowId.localeCompare(b.rowId),
    )
  }

  failedReports(): TaskFailedReport[] {
    return [...this.failed.values()].flat()
  }

  /** 原地撤销：连正在分批建集/巡检/投递的同一索引实例也立即失效。 */
  forget(id: string): void {
    this.removed++
    this.cards.delete(id)
    this.active.delete(id)
    this.recent.delete(id)
    this.pending.delete(id)
    this.failed.delete(id)
    this.deadlines.set(id, Infinity)
    this.watchIds.delete(id)
    this.recoverIds.delete(id)
    this.latest = undefined
  }

  /** 唯一写入口：把任务投影进各视图，并维护到期堆。 */
  publish(task: BotTask): void {
    const { id, status, outbox } = task
    const cards: DecisionCardRow[] = []
    const project = (wait: TaskWait | TaskDecisionRecord, answer?: string): void => {
      const { waitingSince, question, options } = wait
      cards.push({
        rowId: decisionRowId(wait.id),
        taskId: id,
        requestId: wait.id,
        title: wait.title || task.title || task.goal || '当前任务',
        question,
        options: options?.slice(),
        answer,
        anchor: wait.anchor ?? task.mainCursor ?? 0,
        waitingSince,
        expiresAt: new Date(answer === undefined ? taskArchiveTime(task) ?? Infinity : Date.parse(waitingSince) + TASK_WAIT_MS).toISOString(),
      })
    }
    for (const item of task.decisions ?? []) project(item, item.answer)
    if (task.wait?.kind === 'decision') project(task.wait)
    if (cards.length) this.cards.set(id, cards)
    else this.cards.delete(id)

    this.active.delete(id)
    if (this.recent.delete(id) && this.latest?.some((item) => item.id === id)) this.latest = undefined
    this.watchIds.delete(id)
    this.recoverIds.delete(id)
    this.failed.delete(id)

    const failed = outbox?.filter((report) => (report.attempts ?? 0) >= REPORT_MAX_ATTEMPTS)
    if (failed?.length) {
      this.failed.set(
        id,
        failed.map((report) => ({
          taskId: id,
          reportId: report.id,
          title: task.title || task.goal.slice(0, 48) || '任务结果',
        })),
      )
    }

    let due = Infinity
    if (outbox?.length) {
      this.pending.set(id, outbox.map((report) => report.id))
      for (const report of outbox) due = Math.min(due, reportRetryAt(report))
    } else {
      this.pending.delete(id)
    }

    if (!task.archivedAt) {
      const until = taskArchiveTime(task) ?? Infinity
      due = Math.min(due, until)
      const agents = task.subagents.filter((agent) => agent.status === 'running')
      const runners = agents.map((agent) => agent.id).sort().join(',')
      const answering = agents.some((agent) => agent.inquiryId)
      if (status === 'running' || runners) this.watchIds.add(id)
      if (status === 'running' || status === 'queued' || runners || (task.routine && !isTerminal(status))) this.recoverIds.add(id)
      if (status === 'queued' || task.pendingWake) due = Math.min(due, Date.parse(task.pendingWake?.acceptedAt ?? task.updatedAt) + 30_000)

      const row: TaskWorkingRow = {
        id,
        status,
        runners,
        until,
        groupKey: task.groupGrant?.key,
        routine: !!task.routine,
        goal: task.goal,
        title: task.title,
        lane: task.lane,
        createdAt: task.createdAt,
        mainCursor: task.mainCursor,
        lastMeaningfulAt: task.lastMeaningfulAt,
        summary:
          taskSummaryLine(task).replace(/[\r\n<>]/g, ' ') +
          (isTerminal(status) && answering ? ' · 正在回答追问' : ''),
      }
      if (!isTerminal(status) || runners) {
        row.wait = task.wait && { ...task.wait, options: task.wait.options?.slice() }
        if (status !== 'interrupted' && (!isTerminal(status) || answering)) {
          row.activity = describeTaskActivity(task)
          if (runners) row.slowLine = describeTaskActivity(task, { slow: true }).line
        }
        this.active.set(id, row)
      } else {
        this.recent.set(id, row)
        if (this.latest && !task.routine) this.latest = [...this.latest, row].sort(newest).slice(0, 2)
      }
    }
    this.deadlines.set(id, due)
  }

  due(now: number): string[] {
    return this.deadlines.due(now)
  }

  needsRecoveryCheck(id: string): boolean {
    return this.active.has(id) || this.pending.has(id)
  }

  pendingIds(): string[] {
    return [...this.pending.keys()]
  }

  pendingReportEvents(): Set<string> {
    const events = new Set<string>()
    for (const [id, reports] of this.pending) for (const report of reports) events.add(`report:${id}:${report}`)
    return events
  }

  open(now: number): TaskWorkingRow[] {
    return [...this.active.values()].filter((row) => row.until > now)
  }

  current(now: number): TaskCurrentRow[] {
    return [...this.open(now), ...this.recent.values()]
      .filter((row) => row.until > now)
      .map(({ id, status, goal, title, lane, lastMeaningfulAt }) => ({ id, status, goal, title, lane, lastMeaningfulAt }))
  }

  previousCursor(cursor: number, now: number): number | undefined {
    let best: TaskWorkingRow | undefined
    for (const rows of [this.active, this.recent]) {
      for (const row of rows.values()) {
        if (row.until > now && row.mainCursor !== undefined && row.mainCursor <= cursor && (!best || row.createdAt > best.createdAt)) {
          best = row
        }
      }
    }
    return best?.mainCursor
  }

  /** 活动条：open 行的 activity，隐形等待过滤；`slow(taskId, runners)` 判定拖慢。 */
  activities(now: number, slow?: (taskId: string, runners: string) => boolean): TaskActivity[] {
    return this.open(now)
      .flatMap(({ id, activity, wait, runners, slowLine }) => {
        if (!activity || (wait && now - Date.parse(wait.waitingSince) >= WAITING_VISIBLE_MS)) return []
        return [slowLine && activity.phase !== 'waiting' && slow?.(id, runners) ? { ...activity, phase: 'slow', line: slowLine } : { ...activity }]
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /** 主 Agent 上下文块（活跃 + 最近，字节预算内）。 */
  context(now: number, groupKey?: string): string {
    const active = this.open(now)
      .filter((row) => row.status !== 'interrupted' && (!row.routine || !!row.wait))
      .sort((a, b) => Number(!!b.wait) - Number(!!a.wait) || newest(a, b))
    if (!this.latest || this.latest.some((row) => row.until <= now)) {
      this.latest = []
      for (const row of this.recent.values()) {
        if (row.routine || row.until <= now || (this.latest[1] && newest(row, this.latest[1]) >= 0)) continue
        this.latest.push(row)
        this.latest.sort(newest)
        if (this.latest.length > 2) this.latest.pop()
      }
    }
    const rows = [...active, ...(this.latest ?? [])].filter((row) => !groupKey || row.groupKey === groupKey)
    const budget = 12_000
    if (rows.reduce((n, row) => n + row.summary.length + 3, 0) <= budget) return rows.map((row) => `· ${row.summary}`).join('\n')
    let text = ''
    for (const row of rows) {
      const line = `· ${row.id} ${row.status}\n`
      if (text.length + line.length > budget - 100) {
        return `${text}共 ${groupKey ? rows.length : active.length} 项活跃任务，未全部列出；用 list_tasks 分页查询。`
      }
      text += line
    }
    return text.trimEnd()
  }
}

/** 工厂（对齐 task-store 侧 `createTaskWorkingSet()` 用法）。 */
export function createTaskWorkingSet(): TaskWorkingSet {
  return new TaskWorkingSet()
}
