/**
 * Bot 任务运行时（Stage D 强行移植 · D4）
 *
 * 官方 `createTaskRuntime(deps)` 是任务引擎最厚的一块：pacer 巡检、organizer/subagent
 * 调度、agent-scheduler、汇报投递（report-receipt）、routine 引擎、board 渲染……
 * 这些强依赖 D5（routine-*）、D6（tools/*、document/board、pi-session、web），
 * 本地尚未落，D4 不能 import（见铁律）。
 *
 * D4 落地策略：**状态机/视图保持真实、调度/投递/工具走 deps 注入 + 默认安全桩**。
 * - 真实：activity/hasWork/activeTasks/answerDecision/resolveIntervention/retryReport/
 *   recover(减配)/resetSession/purgeArchivedTasks(减配)。
 * - 注入位（默认 no-op / 空）：mainTools(D6)、wakeTask(D6 调度)、deliverReport(D6 投递)、
 *   onRecovered(D6 续跑)、routineDeleting、runRoutine/recoverRoutineReport/purgeRoutine(D5)。
 *
 * 对齐 D3 `InjectedTaskRuntime`；不 import D5/D6/D7、IPC/renderer，不改 main-bot-service。
 * 装配回填统一留 D8。
 */

import { isTaskArchived, isTerminal, REPORT_MAX_ATTEMPTS, describeTaskActivity } from './task-core'
import { makeEntry } from './bot-board'
import { createTaskPacer } from './task-pacer'
import { LOCAL_BOT_OWNER } from './bot-quota'
import { currentPurge, withPurgeLock, purgeMatches } from './task-cleanup'
import type { BotTask, TaskActivity } from '../../../types/bot/task'
import type { BotStore } from './bot-store'
import type { BotToolDefinition } from './main-bot-session'
import type { createTaskStore } from './task-store'
import type { InjectedTaskRuntime } from './main-bot-service'

type TaskStore = ReturnType<typeof createTaskStore>

const REPORT_TEXT_MAX = 600

export interface TurnContext {
  userSpoke?: () => boolean
  groupKey?: string
  localRelays?: boolean
  onDispatch?: unknown
  userAttachmentIds?: string[]
  [key: string]: unknown
}

export interface TaskRuntimeDeps {
  store: BotStore
  /** 具体 task-store 实例（createTaskStore 的返回）。 */
  tasks: TaskStore
  now?: () => number
  /** 登录/会话修订号：mainTools 每轮捕获，变更即失效（D6 会话装配提供）。 */
  sessionRevision?: () => number
  autoCompaction?: unknown
  /** 活动计数变更回调（触发 UI 刷新）。 */
  onActivity?: (ownerId: string, botId: string) => void
  /** D6：主 Agent 工具集（organizer/subagent/answer…）；缺省返回空。 */
  mainTools?: (ownerId: string, botId: string, ctx: TurnContext) => BotToolDefinition[]
  /** D6：答复/授权后唤醒调度器续跑；缺省 no-op。 */
  wakeTask?: (ownerId: string, task: BotTask) => void
  /** D6：outbox 汇报投递（flushOutbox）；缺省 no-op。 */
  deliverReport?: (ownerId: string, task: BotTask) => void
  /** D6：recover 后对"需要续跑/唤醒"的任务做调度；缺省 no-op。 */
  onRecovered?: (ownerId: string, botId: string, task: BotTask) => void
  /** D5：例行计划删除中标记查询；缺省视为未在删除。 */
  routineDeleting?: (ownerId: string, botId: string, planId: string) => boolean
  /** 巡检归属的 owner（本地单用户）。 */
  owner?: string
  /** 巡检用时区（缺省系统时区）。 */
  timeZone?: string
  /** D6：负责人（Organizer）这一轮是否在跑；巡检据此不打扰忙碌的负责人。 */
  organizerBusy?: (ownerId: string, botId: string, taskId: string) => boolean
  /** D6：巡检叫醒负责人（`wake` 已含隐藏轮次前缀）。缺省只落看板与事件，不叫醒。 */
  wakeOrganizer?: (ownerId: string, botId: string, task: BotTask, wake: string) => void
  /** D6：问答快车道执行者停摆交给监督者。 */
  superviseStall?: (ownerId: string, botId: string, task: BotTask, agentId: string, flag: string, trail: string) => void
  /** 巡检暂停条件（官方：app 未 ready 时不跳）。 */
  paused?: () => boolean
}

export function createTaskRuntime(deps: TaskRuntimeDeps): InjectedTaskRuntime {
  const { store, tasks } = deps
  const clock = deps.now ?? Date.now
  const timestamp = () => new Date(clock()).toISOString()

  let generation = 0
  const workCounts = new Map<string, number>()
  const writers = new Map<Promise<unknown>, string>()
  const taskKey = (owner: string, bot: string, task: string): string => JSON.stringify([owner, bot, task])

  function changed(ownerId: string, botId: string): void {
    try {
      deps.onActivity?.(ownerId, botId)
    } catch {
      /* ignore */
    }
  }

  const available = (ownerId: string, botId: string): boolean =>
    store.list(ownerId).some((bot) => bot.id === botId && !bot.pendingRemoval)

  /** D6 调度器在跑异步工作时登记，用于 hasWork / busy。 */
  function track<T>(ownerId: string, botId: string, work: Promise<T>, task?: BotTask): Promise<T> {
    if (task) writers.set(work, taskKey(ownerId, botId, task.id))
    const lifetime = generation
    const key = `${ownerId}:${botId}`
    const prior = workCounts.get(key) ?? 0
    workCounts.set(key, prior + 1)
    if (!prior) changed(ownerId, botId)
    return work.finally(() => {
      writers.delete(work)
      if (generation === lifetime) {
        const left = (workCounts.get(key) ?? 1) - 1
        if (left) workCounts.set(key, left)
        else {
          workCounts.delete(key)
          changed(ownerId, botId)
        }
      }
    })
  }

  /** 巡检器：到期归档、执行者停摆、到点提醒、有步骤没人管（官方 pacer tick）。 */
  const pacer = createTaskPacer({
    store,
    tasks,
    owner: deps.owner ?? LOCAL_BOT_OWNER,
    clock,
    ...(deps.timeZone !== undefined ? { timeZone: deps.timeZone } : {}),
    ...(deps.organizerBusy ? { organizerBusy: deps.organizerBusy } : {}),
    wake: (wakeOwnerId, wakeBotId, wakeTask, wakeText) => deps.wakeOrganizer?.(wakeOwnerId, wakeBotId, wakeTask, wakeText),
    ...(deps.superviseStall ? { supervise: deps.superviseStall } : {}),
    onChanged: changed,
    ...(deps.paused ? { paused: deps.paused } : {}),
  })

  function runningKey(task: BotTask): string {
    return task.subagents
      .filter((agent) => agent.status === 'running')
      .map((agent) => agent.id)
      .sort()
      .join(',')
  }

  /** 慢任务判定来自巡检器维护的心跳状态（官方 pacer `slowState`）。 */
  function slowOf(ownerId: string, botId: string, taskId: string): boolean {
    return pacer.isSlow(ownerId, botId, taskId)
  }

  /** 传入任务列表时按当前时刻过滤 + 描述（list_tasks 之类工具复用）。 */
  function activeTaskActivities(list: readonly BotTask[], now: number, slow: (task: BotTask) => boolean): TaskActivity[] {
    return list
      .filter((task) => !isTaskArchived(task, now) && (isTerminal(task.status) || task.status !== 'interrupted'))
      .map((task) => describeTaskActivity(task, { slow: slow(task) }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  function releaseTask(owner: string, task: BotTask): void {
    // D6 会在这里 endRun（回收 organizer/supervisor/subagent 会话租约）。D4 只刷新活动。
    changed(owner, task.botId)
  }

  function deletingTask(owner: string, bot: string, task: BotTask): boolean {
    return !!task.routine && deps.routineDeleting?.(owner, bot, task.routine.planId) === true
  }

  function resolveRequest(owner: string, bot: string, taskId: string, requestId: string, reply: unknown): void {
    if (reply !== false) tasks.modelRoute(owner, bot, taskId)
    const now = clock()
    const current = tasks.get(owner, bot, taskId)
    if (deletingTask(owner, bot, current)) throw new Error('执行任务正在删除。')
    if (isTaskArchived(current, now)) {
      if (!current.archivedAt) releaseTask(owner, tasks.expire(owner, bot, taskId, now))
      throw new Error('请求已过期，可重新发起任务。')
    }
    const next =
      typeof reply === 'boolean'
        ? tasks.resolveIntervention(owner, bot, taskId, requestId, reply, clock())
        : tasks.answerDecision(owner, bot, taskId, requestId, reply, clock())
    changed(owner, bot)
    if (reply === false) releaseTask(owner, next)
    try {
      if (typeof reply === 'string') {
        tasks.appendBoard(owner, bot, taskId, makeEntry('decision', 'system', { text: `用户决定：${reply.trim().slice(0, REPORT_TEXT_MAX)}` }))
      }
      tasks.appendEvent(owner, bot, taskId, {
        at: next.updatedAt,
        kind: reply === false ? 'stopped' : 'intervention',
        text:
          typeof reply === 'string'
            ? '用户已回答问题'
            : reply
              ? `用户允许追加 ${next.interventionLimit - next.interventions} 次介入，上限 ${next.interventionLimit}`
              : '用户不追加额度并停止任务',
      })
    } catch (error) {
      console.warn('[Proma Bot] 记录用户决定失败', taskId, error)
    }
    if (reply !== false) deps.wakeTask?.(owner, next)
  }

  /** 清理闸内的 idle 判定（减配：outbox/routine 之外一律视为空闲，D6 会补调度占用）。 */
  function idle(owner: string, bot: string, task: BotTask): boolean {
    if (task.outbox?.length) return false
    if (task.routine && deps.routineDeleting?.(owner, bot, task.routine.planId)) return false
    return true
  }

  function purgeTasks(owner: string, bot: string, scope: { before: number; report: PurgeReport }, check: () => void): Promise<void> {
    return (
      tasks.purgeTasks(
        owner,
        bot,
        tasks.workingSet(owner, bot).open(clock()).map((row) => row.id),
        scope,
        check,
        (cards, resuming) => {
          if (resuming) return new Set(cards.filter((task) => idle(owner, bot, task)).map((task) => task.id))
          return new Set(cards.filter((task) => purgeMatches(task, scope) && idle(owner, bot, task)).map((task) => task.id))
        },
      ) ?? Promise.resolve()
    )
  }

  interface PurgeReport {
    removed: string[]
    skipped: Array<{ taskId: string; reason: string }>
  }

  return {
    activity(ownerId: string, botId: string, list?: BotTask[]): TaskActivity[] {
      const now = clock()
      if (list) return activeTaskActivities(list, now, (task) => slowOf(ownerId, botId, task.id))
      return tasks.workingSet(ownerId, botId).activities(now, (taskId) => slowOf(ownerId, botId, taskId))
    },

    hasWork: (ownerId: string, botId: string): boolean => workCounts.has(`${ownerId}:${botId}`),

    activeTasks: (owner: string, bot: string, groupKey?: string): unknown[] => {
      // 主 Agent 上下文：工作集给的是文本块（context），这里同时返回结构化 current 行。
      const set = tasks.workingSet(owner, bot)
      const now = clock()
      void set.context(now, groupKey)
      return set.current(now)
    },

    answerDecision(owner: string, bot: string, taskId: string, requestId: string, answer: unknown): void {
      if (typeof answer !== 'string') throw new Error('答复无效。')
      resolveRequest(owner, bot, taskId, requestId, answer)
    },

    resolveIntervention(owner: string, bot: string, taskId: string, requestId: string, allow: unknown): void {
      if (typeof allow !== 'boolean') throw new Error('授权无效。')
      resolveRequest(owner, bot, taskId, requestId, allow)
    },

    retryReport(owner: string, bot: string, taskId: string, reportId: string): void {
      const saved = tasks.mutate(owner, bot, taskId, (current) => {
        if (deletingTask(owner, bot, current)) throw new Error('执行任务正在删除。')
        const item = current.outbox?.find((report) => report.id === reportId)
        if (!item || (item.attempts ?? 0) < REPORT_MAX_ATTEMPTS) throw new Error('该报告已送达或正在重试。')
        return {
          ...current,
          outbox: current.outbox?.map((report) => (report === item ? { ...report, attempts: 0, nextAttemptAt: timestamp() } : report)),
        }
      })
      deps.deliverReport?.(owner, saved)
      changed(owner, bot)
    },

    purgeArchivedTasks(...args: any[]): void {
      const [owner, bot, before, check] = args as [string, string, number, (() => boolean) | undefined]
      const root = store.taskRoot(owner, bot)
      if (currentPurge(root)) return
      const current = () => (check ? check() : true)
      const report: PurgeReport = { removed: [], skipped: [] }
      void withPurgeLock(root, () => purgeTasks(owner, bot, { before, report }, current))
    },

    // ── D5：例行（routine）——依赖 routine-engine/worker/report/memory，未落 → 安全桩 ──
    revokeRoutineReports(): void {
      // D5：中止在飞的例行汇报投递。D4 无投递队列 → no-op。
    },

    purgeRoutine(): void {
      // D5：按 planId 裁剪例行任务；需 routine 计划上下文。D4 不接线 → no-op。
    },

    recoverRoutineReport(): unknown {
      // D5：接管上次失败/中断的例行执行。D4 无 routine 引擎 → 明确未接管。
      throw new Error('例行执行未启用（D5 未装配）。')
    },

    runRoutine(): Promise<unknown> {
      // D5：派发一次例行执行。D4 无 routine-engine/worker → 明确未启用。
      return Promise.reject(new Error('例行执行未启用（D5 未装配）。'))
    },

    mainTools(ownerId: string, botId: string, ctx: TurnContext): BotToolDefinition[] {
      // D6：organizer/subagent/answer/list 等主 Agent 工具。D4 无 tools/* → 注入位。
      return deps.mainTools?.(ownerId, botId, ctx) ?? []
    },

    start(): void {
      // 官方 pacer：setInterval(tick, PACER_INTERVAL_MS)（30s）。到点提醒、执行者停摆、
      // 有步骤没人管都在 task-pacer 里判定；叫醒负责人走 wakeOrganizer 注入位。
      pacer.start()
    },

    stop(): void {
      pacer.stop()
    },

    resetSession(): void {
      generation++
      workCounts.clear()
      writers.clear()
      tasks.clearIndexes()
    },

    recover(ownerId: string, botId: string): void {
      if (!available(ownerId, botId) || !tasks.writable(ownerId, botId)) return
      const recovered = tasks.recoverInterrupted(ownerId, botId, clock(), (task) => deletingTask(ownerId, botId, task))
      for (const task of recovered) deps.onRecovered?.(ownerId, botId, task)
      for (const id of tasks.workingSet(ownerId, botId).pendingIds()) {
        deps.deliverReport?.(ownerId, tasks.get(ownerId, botId, id))
      }
    },
  }
}

/** 编译期断言（纯类型）：工厂返回值可赋值给 D3 `InjectedTaskRuntime`。 */
type _RuntimeAssignable = ReturnType<typeof createTaskRuntime> extends InjectedTaskRuntime ? true : never
const _runtimeAssignable: _RuntimeAssignable = true
void _runtimeAssignable
// 注：track/runningKey/writers/taskKey/generation 是 D6 调度器的既有接缝，
//     D4 保留其形状但不接线（pacer/scheduler 属 D6/D8）；noUnusedLocals=false。
